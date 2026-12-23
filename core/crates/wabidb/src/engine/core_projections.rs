//! Core projections whose way of counting has a version.
//!
//! `projections/snapshot.json` holds finished rows, and replay only adds the
//! commits after its watermark. So when a build counts an event differently
//! from the build that saved the rows, the old commits keep the old counts and
//! the new ones get the new. The snapshot therefore records which version
//! counted each projection of [`CORE_PROJECTIONS`] (as it does for domain
//! modules, `crate::domain_modules`). When the version it names is not this
//! build's, a start counts the projection once more from the whole log.
//!
//! # The recount can lose nothing
//!
//! It runs after the ordinary start-up replay, into a separate state. Its rows
//! replace the saved ones only when the log is whole, every record of it could
//! be read, and each projection's own check says that nothing but the counts
//! differs. In every other case the saved rows stay, one warning says so, and
//! the snapshot remembers it (`kept_saved_below`). No outcome refuses a start,
//! and the log is only read.
//!
//! The snapshot file is not rewritten at the start: the next ordinary save
//! writes the recounted rows and the version together. A process that stops
//! before that recounts again at its next start, with the same result.
//!
//! Older builds ignore the field and drop it when they save. A directory that
//! went back to one and returns is recounted again, which is right: the older
//! build counted its own way in between.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::crypto::stream_key_registry::StreamKeyRegistry;
use crate::engine::locks::ProjectionState;
use crate::error::Result;
use crate::projections::barrier::LinearizabilityBarrier;
use crate::projections::forum::ForumProjection;
use crate::projections::handler::{DispatchTable, Projection};

/// What a snapshot says about one projection of [`CORE_PROJECTIONS`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CoreMark {
    /// The version that counted every commit (above `kept_saved_below`).
    pub version: u32,
    /// Set when saved rows were kept instead of recounted: what they hold up
    /// to this commit was counted by an older build.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kept_saved_below: Option<u64>,
}

pub type CoreMarks = BTreeMap<String, CoreMark>;

/// One core projection with a counting version.
pub(crate) struct CoreProjection {
    pub name: &'static str,
    /// Raise this when a handler counts or stores something differently for
    /// an event it already handled.
    pub version: u32,
    /// Every in-memory index the handler writes, and no other handler does.
    pub indexes: &'static [&'static str],
    handler: fn() -> Arc<dyn Projection>,
    /// Whether these rows hold anything the versions count differently.
    holds_counts: fn(&ProjectionState) -> bool,
    /// `Err` with the reason when the recount (second) differs from the saved
    /// rows (first) in anything but the counts.
    only_counts_differ: fn(&ProjectionState, &ProjectionState) -> std::result::Result<(), String>,
}

/// The core projections with a counting version. Version history:
/// `docs/architecture/STORAGE_FORMAT.md` §4.2.
pub(crate) const CORE_PROJECTIONS: &[CoreProjection] = &[CoreProjection {
    name: "forum",
    // 1: every press of a vote button counts. Never written to a snapshot by a
    //    released build; what has no version was counted this way.
    // 2: one vote per account and post, with a row per voter.
    version: 2,
    indexes: &["forum_posts", "forum_votes"],
    handler: || Arc::new(ForumProjection),
    holds_counts: ForumProjection::holds_posts,
    only_counts_differ: ForumProjection::only_votes_differ,
}];

/// The projections offline inspection cannot compare with a replay, each with
/// the sentence its receipt gives.
pub(crate) fn not_comparable(marks: &CoreMarks) -> Vec<(&'static CoreProjection, String)> {
    CORE_PROJECTIONS
        .iter()
        .filter_map(|projection| {
            let name = projection.name;
            let note = match marks.get(name) {
                Some(CoreMark { version, kept_saved_below: None }) if *version == projection.version => return None,
                Some(CoreMark { version, kept_saved_below: Some(below) }) if *version == projection.version => format!(
                    "{name}: not compared with the log; its counts up to commit {below} were kept from an older build"
                ),
                Some(CoreMark { version, .. }) => format!(
                    "{name}: not compared with the log; it was saved with counting version {version}, this build has {}; \
                     the next start recounts it or keeps it",
                    projection.version
                ),
                None => format!(
                    "{name}: not compared with the log; it was saved by an older build; the next start recounts it or keeps it"
                ),
            };
            Some((projection, note))
        })
        .collect()
}

/// What a start still has to do about the saved core projections.
pub(crate) struct Upgrade {
    marks: CoreMarks,
    stale: Vec<&'static CoreProjection>,
    saved_watermark: u64,
}

/// Look at the loaded snapshot, before replay changes `state`. The state takes
/// over the marks that hold; a stale projection has none until [`Upgrade::finish`],
/// so a snapshot saved in between does not vouch for it.
pub(crate) fn begin(state: &ProjectionState, saved: CoreMarks, saved_watermark: u64) -> Upgrade {
    let mut marks = CoreMarks::new();
    let mut stale = Vec::new();
    for projection in CORE_PROJECTIONS {
        let current = CoreMark { version: projection.version, kept_saved_below: None };
        match saved.get(projection.name) {
            Some(mark) if mark.version == projection.version => {
                marks.insert(projection.name.into(), *mark);
            }
            // Replay counts everything there is to count itself.
            _ if saved_watermark == 0 || !(projection.holds_counts)(state) => {
                marks.insert(projection.name.into(), current);
            }
            _ => stale.push(projection),
        }
    }
    state.set_core_marks(marks.clone());
    Upgrade { marks, stale, saved_watermark }
}

impl Upgrade {
    /// After a successful start-up replay: recount what is stale, or keep it.
    pub(crate) async fn finish(
        self,
        state: &ProjectionState,
        data_dir: &Path,
        bootstrap_key: &[u8; 32],
        incomplete_below: Option<u64>,
    ) {
        let Self { mut marks, stale, saved_watermark } = self;
        for projection in stale {
            let name = projection.name;
            let started = std::time::Instant::now();
            let kept = match incomplete_below {
                Some(below) => Some(format!("the log is incomplete below commit {below}")),
                None => match recount(projection, data_dir, bootstrap_key).await {
                    Ok(recounted) => match (projection.only_counts_differ)(state, &recounted) {
                        Ok(()) => {
                            state.take_indexes_from(&recounted, projection.indexes);
                            None
                        }
                        Err(reason) => Some(reason),
                    },
                    // The disk, not the data: nothing is decided, and the
                    // next start tries again.
                    Err(error) if error.is_storage_fault() => {
                        tracing::warn!(
                            "{name}: the saved counts could not be recounted from the log ({error}); \
                             they stay as they are until the next start tries again"
                        );
                        continue;
                    }
                    Err(error) => Some(format!("the log cannot be read as a whole ({error})")),
                },
            };
            match &kept {
                None => tracing::info!(
                    "{name}: the saved counts were recounted from the log, once, because this version \
                     counts differently ({:.1} s)",
                    started.elapsed().as_secs_f64()
                ),
                Some(reason) => tracing::warn!(
                    "{name}: the saved counts up to commit {saved_watermark} stay as an older version \
                     counted them, because they cannot be recounted from the log: {reason}"
                ),
            }
            marks.insert(
                name.into(),
                CoreMark { version: projection.version, kept_saved_below: kept.map(|_| saved_watermark) },
            );
        }
        state.set_core_marks(marks);
    }
}

/// This projection alone, from the whole log, in a state of its own.
async fn recount(
    projection: &CoreProjection,
    data_dir: &Path,
    bootstrap_key: &[u8; 32],
) -> Result<ProjectionState> {
    let state = Arc::new(ProjectionState::new());
    let table = DispatchTable::new(vec![(projection.handler)()])?;
    let barrier = LinearizabilityBarrier::new(Arc::clone(&state));
    let keys = tokio::sync::Mutex::new(StreamKeyRegistry::new());
    super::replay::replay_projections(data_dir, &keys, bootstrap_key, &state, &table, &barrier, 0).await?;
    drop(barrier);
    // Keep only what was asked for: replay also notes events nobody handles.
    let result = ProjectionState::new();
    result.take_indexes_from(&state, projection.indexes);
    Ok(result)
}
