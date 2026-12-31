//! Private artifact writes: ordered CAS and durable receipt, never chat fan-out.
use super::*;
use crate::error::{AppError, Result as ApiResult};
use wabidb::projections::workspace::{self, WorkspaceDelta, WorkspaceRecord};
pub(crate) static WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

impl WdbAdapter {
    pub fn workspace_get(&self, key: &str) -> ApiResult<Option<WorkspaceRecord>> {
        self.engine
            .projection_state()
            .get(workspace::INDEX, key.as_bytes())
            .map(|b| workspace::decode(&b))
            .transpose()
            .map_err(AppError::from)
    }

    /// Go through the records whose key begins with `prefix`, away from the tasks that answer
    /// people. A record can have many megabytes, so each is copied by itself: a save waits for one
    /// copy at most, never for the whole walk. `look` gets the stored bytes and keeps what it needs.
    pub async fn workspace_walk<T: Send + 'static>(
        &self,
        prefix: &str,
        mut look: impl FnMut(&[u8]) -> ApiResult<Option<T>> + Send + 'static,
    ) -> ApiResult<Vec<T>> {
        let (records, prefix) = (self.engine.projection_state().clone(), prefix.to_owned());
        tokio::task::spawn_blocking(move || {
            let mut keys = Vec::new();
            records.prefix_scan(workspace::INDEX, prefix.as_bytes(), |key, _| keys.push(key.to_vec()));
            let mut kept = Vec::new();
            for key in keys {
                if let Some(bytes) = records.get(workspace::INDEX, &key) {
                    kept.extend(look(&bytes)?);
                }
            }
            Ok(kept)
        })
        .await
        .map_err(|error| AppError::Internal(error.to_string()))?
    }

    async fn commit_workspace_event(
        &self,
        actor: u64,
        key: &str,
        event_type: &str,
        plaintext: Vec<u8>,
    ) -> ApiResult<()> {
        // Held until the document is saved, so a delete that is closing a file looks at it again.
        let _changes_document = self.upload_writes.begin_document(key).await;
        let stream_id = format!("workspace:{key}");
        self.engine.get_or_create_stream_key(&stream_id).await?;
        self.engine
            .run_command(CommandCommit {
                caller_user_id: actor,
                caller_device_id: "primary".into(),
                command_name: event_type.into(),
                idempotency_key: None,
                // Artifacts have private object streams; channel association is ACL-only.
                room_owner_precondition: None,
                essential: true,
                events: vec![EventToWrite {
                    stream_id,
                    event_type: event_type.into(),
                    stream_kind: 6,
                    record_kind: RecordKind::Event,
                    plaintext,
                }],
                response_tx: tokio::sync::oneshot::channel().0,
            })
            .await?;
        Ok(())
    }

    // The sequencer receipt includes projection completion. Verify the actual read
    // model before acknowledging a write; a missing handler must not look saved.
    fn workspace_receipt(&self, expected: WorkspaceRecord) -> ApiResult<WorkspaceRecord> {
        let actual = self.workspace_get(&expected.key)?;
        if actual.as_ref() != Some(&expected) {
            return Err(AppError::Internal("Workspace commit was not applied to its read model; retain the pending local changes".into()));
        }
        Ok(expected)
    }

    pub async fn workspace_put(
        &self,
        actor: u64,
        key: &str,
        expected: u64,
        owner: u64,
        value: serde_json::Value,
    ) -> ApiResult<WorkspaceRecord> {
        let _guard = WRITES.lock().await;
        let before = self.workspace_get(key)?;
        if before.as_ref().map_or(0, |r| r.revision) != expected
            || before.as_ref().is_some_and(|r| r.owner_user_id != owner)
        {
            return Err(AppError::Conflict(
                "Workspace changed; reload without discarding the local draft".into(),
            ));
        }
        let row = WorkspaceRecord {
            schema: 1,
            key: key.into(),
            revision: expected
                .checked_add(1)
                .ok_or_else(|| AppError::Conflict("Revision exhausted".into()))?,
            owner_user_id: owner,
            value,
        };
        let bytes = serde_json::to_vec(&row).map_err(|e| AppError::Internal(e.to_string()))?;
        workspace::decode(&bytes).map_err(|_| {
            AppError::BadRequest("Workspace exceeds supported storage limits".into())
        })?;
        self.commit_workspace_event(actor, key, workspace::EVENT, bytes)
            .await?;
        self.workspace_receipt(row)
    }

    pub async fn workspace_append(
        &self,
        actor: u64,
        delta: WorkspaceDelta,
    ) -> ApiResult<WorkspaceRecord> {
        let _guard = WRITES.lock().await;
        let before = self
            .workspace_get(&delta.key)?
            .ok_or_else(|| AppError::NotFound("Workspace not found".into()))?;
        if before.revision != delta.expected_revision {
            return Err(AppError::Conflict("Workspace changed".into()));
        }
        let row = workspace::apply_delta(before, &delta).map_err(|_| {
            AppError::BadRequest("Workspace update exceeds supported limits".into())
        })?;
        let bytes = serde_json::to_vec(&delta).map_err(|e| AppError::Internal(e.to_string()))?;
        self.commit_workspace_event(actor, &delta.key, workspace::DELTA_EVENT, bytes)
            .await?;
        self.workspace_receipt(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn a_save_does_not_wait_for_a_walk() {
        let directory = tempfile::tempdir().unwrap();
        let store = WdbAdapter::open(directory.path()).await.unwrap();
        let uid = store.create_user("walker", None, "registered").await.unwrap();
        let value = serde_json::json!({ "updates": [] });
        store.workspace_put(uid, "artifact:one", 0, uid, value.clone()).await.unwrap();
        let (begins, begun) = tokio::sync::oneshot::channel();
        let (saved, goes_on) = std::sync::mpsc::channel();
        let mut begins = Some(begins);
        let walk = store.workspace_walk("artifact:", move |_| {
            if let Some(begins) = begins.take() {
                let _ = begins.send(());
            }
            Ok(Some(goes_on.recv_timeout(std::time::Duration::from_secs(20)).is_ok()))
        });
        let save = async {
            begun.await.unwrap();
            store.workspace_put(uid, "artifact:two", 0, uid, value).await.unwrap();
            saved.send(()).unwrap();
        };
        let (seen, ()) = tokio::join!(walk, save);
        assert_eq!(seen.unwrap(), [true]);
    }

    #[tokio::test]
    async fn workspace_cas_preserves_committed_content() {
        let directory = tempfile::tempdir().unwrap();
        let store = WdbAdapter::open(directory.path()).await.unwrap();
        let uid = store
            .create_user("workspace-test", None, "registered")
            .await
            .unwrap();
        let value = serde_json::json!({"updates":[],"title":"Original","sequence":1});
        let first = store
            .workspace_put(uid, "artifact:test", 0, uid, value.clone())
            .await
            .unwrap();
        assert!(store
            .workspace_put(uid, "artifact:test", 0, uid, value.clone())
            .await
            .is_err());
        assert!(store
            .workspace_put(uid, "artifact:test", 1, uid + 1, value.clone())
            .await
            .is_err());
        assert_eq!(
            store.workspace_get("artifact:test").unwrap().unwrap(),
            first
        );
        assert_eq!(store.workspace_walk("artifact:", |bytes| Ok(Some(bytes.len()))).await.unwrap().len(), 1);
        // A place on a slide, as the mouse or an imported file gives it: saved is saved, digit for digit.
        let mut place = 0.123_456_789_012_3_f64;
        for number in 0..200 {
            place = (place * 1_103.515_245 + 0.12345).fract();
            store.workspace_put(uid, &format!("session:{number}"), 0, uid, serde_json::json!({ "x": place })).await.unwrap();
        }
        let d = WorkspaceDelta {
            key: first.key,
            expected_revision: 1,
            update: "abc".into(),
            title: "Updated".into(),
            sequence: 2,
            updated_at: 3,
        };
        let accepted = store.workspace_append(uid, d.clone()).await.unwrap();
        assert_eq!(
            store.workspace_get("artifact:test").unwrap().unwrap(),
            accepted
        );
        assert_eq!(accepted.value["updates"][0], "abc");
        assert!(store.workspace_append(uid, d).await.is_err());
        assert_eq!(
            store.workspace_get("artifact:test").unwrap().unwrap(),
            accepted
        );
        assert!(store.is_healthy());
    }
}
