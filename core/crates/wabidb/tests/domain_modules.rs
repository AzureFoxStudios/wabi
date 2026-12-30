//! Domain modules (`wabidb::domain_modules`), exercised only through the
//! engine's public API, as a crate outside the engine would use it.
//!
//! The module here keeps running totals. Adding is not idempotent, so an
//! event applied twice or not at all shows up as a wrong total.

use std::path::Path;
use std::sync::Arc;
use wabidb::domain_modules::{DomainEvent, DomainIndexes, DomainModule, DomainProjection};
use wabidb::engine::{WabiDbConfig, WabiDbEngine};
use wabidb::error::{Result, WabiError};
use wabidb::projections::handler::DurableEvent;

const ADDED: &str = "tally.added";
const CLEARED: &str = "tally.cleared";

/// `tally.added` carries "<name>=<amount>"; `tally.cleared` carries "<name>".
/// `factor` stands for a change of projection logic between versions.
struct Tally {
    factor: u64,
}

impl DomainProjection for Tally {
    fn apply(&self, event: &DurableEvent, indexes: &DomainIndexes<'_>) -> Result<()> {
        let text = String::from_utf8_lossy(&event.payload).to_string();
        if event.event_type == CLEARED {
            indexes.delete("totals", text.as_bytes())?;
            return Ok(());
        }
        let (name, amount) = text.split_once('=').expect("name=amount");
        let amount: u64 = amount.parse().expect("amount");
        let before = indexes
            .get("totals", name.as_bytes())?
            .map_or(0, |bytes| u64::from_be_bytes(bytes.try_into().unwrap()));
        let total = before + amount * self.factor;
        indexes.put("totals", name.as_bytes().to_vec(), total.to_be_bytes().to_vec())?;
        indexes.put("last_commit", name.as_bytes().to_vec(), event.commit_seq.to_be_bytes().to_vec())
    }
}

fn tally(version: u32, factor: u64) -> DomainModule {
    DomainModule {
        id: "tally",
        version,
        event_types: &[ADDED, CLEARED],
        projection: Arc::new(Tally { factor }),
    }
}

fn config(path: &Path) -> WabiDbConfig {
    let mut config = WabiDbConfig::new(path.into(), [0x41; 32]);
    config.allow_init = true;
    config
}

async fn open(path: &Path, modules: Vec<DomainModule>) -> WabiDbEngine {
    WabiDbEngine::open_with_modules(config(path), "node-1".into(), modules).await.unwrap()
}

fn event(kind: &str, stream: &str, payload: &str) -> DomainEvent {
    DomainEvent { stream_id: stream.into(), event_type: kind.into(), payload: payload.as_bytes().to_vec() }
}

async fn add(engine: &WabiDbEngine, name: &str, amount: u64) -> u64 {
    engine
        .write_domain_events("tally", 1, "add", None, vec![event(ADDED, &format!("tally.{name}"), &format!("{name}={amount}"))])
        .await
        .unwrap()
        .commit_seq
}

fn totals(engine: &WabiDbEngine) -> Vec<(String, u64)> {
    engine
        .domain_reader("tally")
        .unwrap()
        .scan_prefix("totals", b"")
        .unwrap()
        .into_iter()
        .map(|(k, v)| (String::from_utf8(k).unwrap(), u64::from_be_bytes(v.try_into().unwrap())))
        .collect()
}

fn named(pairs: &[(&str, u64)]) -> Vec<(String, u64)> {
    pairs.iter().map(|(name, total)| (name.to_string(), *total)).collect()
}

async fn write_history(engine: &WabiDbEngine) {
    add(engine, "a", 5).await;
    add(engine, "b", 7).await;
    add(engine, "a", 1).await;
    add(engine, "gone", 9).await;
    engine
        .write_domain_events("tally", 1, "clear", None, vec![event(CLEARED, "tally.gone", "gone")])
        .await
        .unwrap();
    // Two streams in one command.
    engine
        .write_domain_events(
            "tally",
            1,
            "add_two",
            None,
            vec![event(ADDED, "tally.a", "a=10"), event(ADDED, "tally.c", "c=3")],
        )
        .await
        .unwrap();
}

const HISTORY: [(&str, u64); 3] = [("a", 16), ("b", 7), ("c", 3)];

#[tokio::test]
async fn a_write_is_applied_before_it_returns_and_reads_see_only_the_module() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), vec![tally(1, 1)]).await;
    let seq = add(&engine, "a", 5).await;
    let reader = engine.domain_reader("tally").unwrap();
    assert_eq!(reader.get("totals", b"a").unwrap(), Some(5u64.to_be_bytes().to_vec()));
    assert_eq!(reader.get("last_commit", b"a").unwrap(), Some(seq.to_be_bytes().to_vec()));
    // Stored under the module's own name, out of the way of core indexes.
    assert_eq!(engine.projection_state().get("domain.tally.totals", b"a").unwrap(), Some(5u64.to_be_bytes().to_vec()));
    assert_eq!(engine.projection_state().get("totals", b"a").unwrap(), None);
    assert!(engine.domain_reader("other").is_err());
}

#[tokio::test]
async fn a_module_cannot_write_outside_its_names() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), vec![tally(1, 1)]).await;
    let refused = |events: Vec<DomainEvent>| {
        let engine = &engine;
        async move {
            let result = engine.write_domain_events("tally", 1, "x", None, events).await;
            assert!(matches!(result, Err(WabiError::Validation { .. })), "{result:?}");
        }
    };
    refused(vec![]).await;
    refused(vec![event("message_created", "tally.a", "a=1")]).await;
    refused(vec![event("tally.unregistered", "tally.a", "a=1")]).await;
    refused(vec![event(ADDED, "channels", "a=1")]).await;
    refused(vec![event(ADDED, "tallyx.a", "a=1")]).await;
    refused(vec![event(ADDED, "tally.", "a=1")]).await;
    refused(vec![event(ADDED, "tally.A/b", "a=1")]).await;
    refused(vec![event(ADDED, "tally.a", "a=1"), event(ADDED, "tally.a", "a=2")]).await;
    assert!(engine.write_domain_events("other", 1, "x", None, vec![event(ADDED, "tally.a", "a=1")]).await.is_err());
    assert_eq!(totals(&engine), vec![]);
}

#[tokio::test]
async fn malformed_modules_are_refused_before_the_directory_is_touched() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("never-created");
    let module = |id: &'static str, event_types: &'static [&'static str]| DomainModule {
        id,
        version: 1,
        event_types,
        projection: Arc::new(Tally { factor: 1 }),
    };
    for modules in [
        vec![module("Tally", &["Tally.added"])],
        vec![module("", &[".added"])],
        vec![module("1tally", &["1tally.added"])],
        vec![module("tally", &[])],
        vec![module("tally", &["added"])],
        vec![module("tally", &["other.added"])],
        vec![module("tally", &["tally."])],
        vec![module("tally", &[ADDED]), module("tally", &[CLEARED])],
        vec![module("tally", &[ADDED, ADDED])],
        // "domain" would be a legal id; a core event type is not a legal name for it.
        vec![module("message_created", &["message_created"])],
    ] {
        let result = WabiDbEngine::open_with_modules(config(&path), "node-1".into(), modules).await;
        assert!(matches!(result, Err(WabiError::Validation { .. })), "{:?}", result.err());
        assert!(!path.exists());
    }
}

#[tokio::test]
async fn indexes_are_the_same_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), vec![tally(1, 1)]).await;
    write_history(&engine).await;
    assert_eq!(totals(&engine), named(&HISTORY));
    drop(engine);
    let engine = open(dir.path(), vec![tally(1, 1)]).await;
    assert_eq!(totals(&engine), named(&HISTORY), "nothing is applied twice");
    add(&engine, "b", 1).await;
    assert_eq!(totals(&engine), named(&[("a", 16), ("b", 8), ("c", 3)]));
}

#[tokio::test]
async fn a_module_absent_for_a_while_comes_back_complete() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), vec![tally(1, 1)]).await;
    write_history(&engine).await;
    drop(engine);
    // A build without the module leaves what belongs to it alone.
    let engine = open(dir.path(), vec![]).await;
    assert!(engine.domain_reader("tally").is_err());
    drop(engine);
    let engine = open(dir.path(), vec![tally(1, 1)]).await;
    assert_eq!(totals(&engine), named(&HISTORY));
    add(&engine, "c", 1).await;
    assert_eq!(totals(&engine), named(&[("a", 16), ("b", 7), ("c", 4)]));
}

#[tokio::test]
async fn a_new_version_rebuilds_with_the_new_logic() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), vec![tally(1, 1)]).await;
    write_history(&engine).await;
    drop(engine);
    let engine = open(dir.path(), vec![tally(2, 10)]).await;
    assert_eq!(totals(&engine), named(&[("a", 160), ("b", 70), ("c", 30)]));
    // The cleared name does not come back from the old indexes.
    assert_eq!(engine.domain_reader("tally").unwrap().get("totals", b"gone").unwrap(), None);
    drop(engine);
    // And back: a version is an identity, not an ordering.
    let engine = open(dir.path(), vec![tally(1, 1)]).await;
    assert_eq!(totals(&engine), named(&HISTORY));
}
