//! Uploaded files that are not where they should be. A start notes them and goes on
//! (`UploadRegistry::reconcile_published_assets`). This looks for them again while the server runs, so
//! that a file which was put back opens by itself.

use crate::state::AppState;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

/// Says beside a 404 that the file is lost, and not deleted. The page's file cache reads it
/// (`uploadHandler` in `frontend/static/sw.js`).
pub const HEADER: &str = "x-wabi-file";

/// One look. Reading the files can take a while and holds nobody up. Only what came back is
/// noted in turn with everything else that changes the server, so that no live backup is made
/// in between.
pub async fn look_again(state: &AppState) {
    let (registry, uploads) = (&state.upload_registry, Path::new(&state.config.uploads_dir));
    let looked = async {
        let Some(seen) = registry.look_again(uploads, state.wdb.engine()).await? else { return Ok(()) };
        state.instance_operations.run(registry.note_seen(seen, uploads, state.wdb.engine())).await
    };
    let looked: std::io::Result<()> = looked.await;
    if let Err(error) = looked {
        tracing::warn!(%error, "the lost uploads could not be looked for; it is tried again in an hour");
    }
}

/// For somebody who waits for the answer, which is two seconds at most. The look goes on after that.
pub async fn look_for_a_moment(state: &Arc<AppState>) {
    let state = Arc::clone(state);
    let look = tokio::spawn(async move { look_again(&state).await });
    let _ = tokio::time::timeout(Duration::from_secs(2), look).await;
}
