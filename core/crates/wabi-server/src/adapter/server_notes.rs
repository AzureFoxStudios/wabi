//! Small documents of the server's own (`wabidb::projections::server_notes`).

use super::WdbAdapter;
use wabidb::command::EventToWrite;
use wabidb::error::Result;

impl WdbAdapter {
    /// Save these changes of them together. None: nothing is written.
    pub(crate) async fn save_notes(&self, actor: u64, name: &str, changes: Vec<EventToWrite>) -> Result<()> {
        if changes.is_empty() {
            return Ok(());
        }
        self.commit_events(actor, name, changes, None).await.map(drop)
    }
}
