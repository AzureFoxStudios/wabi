//! Runtime operation admission for coordinated checkpoints. This gate is a
//! temporary local pause, never a durable writer fence or promotion verdict.
use std::{
    future::Future,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
};
use tokio::{
    sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock},
    task::JoinHandle,
};

#[derive(Clone, Default)]
pub struct InstanceOperations {
    gate: Arc<RwLock<()>>,
    waiting: Arc<AtomicUsize>,
    interrupted: Arc<AtomicBool>,
}
struct Lease {
    gate: Arc<RwLock<()>>,
    /// Empty only while the whole operation waits for bytes of its request (`BodyWait`).
    reader: Mutex<Option<OwnedRwLockReadGuard<()>>>,
}
impl Lease {
    fn hold(&self, reader: Option<OwnedRwLockReadGuard<()>>) -> Option<OwnedRwLockReadGuard<()>> {
        std::mem::replace(&mut *self.reader.lock().unwrap_or_else(|e| e.into_inner()), reader)
    }
}
struct Waiting<'a>(&'a AtomicUsize);
impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}
struct Completion {
    // Keep admission until after the interruption flag is published on drop.
    // A waiting pause must not acquire the writer before seeing this flag.
    _lease: Arc<Lease>,
    interrupted: Arc<AtomicBool>,
    completed: bool,
}
impl Drop for Completion {
    fn drop(&mut self) {
        if !self.completed {
            self.interrupted.store(true, Ordering::Release);
        }
    }
}
tokio::task_local! { static OPERATION: Arc<Lease>; }

#[derive(Debug)]
pub struct Quiescent {
    _writer: OwnedRwLockWriteGuard<()>,
}
#[derive(Debug, thiserror::Error)]
pub enum PauseError {
    #[error("cannot pause an instance from inside its admitted operation")]
    FromOperation,
    #[error(
        "an admitted operation was interrupted; checkpoint safety requires restart and recovery"
    )]
    InterruptedOperation,
}

impl InstanceOperations {
    fn inherited(&self) -> Option<Arc<Lease>> {
        OPERATION
            .try_with(Arc::clone)
            .ok()
            .filter(|lease| Arc::ptr_eq(&lease.gate, &self.gate))
    }
    async fn lease(&self) -> Arc<Lease> {
        if let Some(lease) = self.inherited() {
            return lease;
        }
        self.waiting.fetch_add(1, Ordering::AcqRel);
        let _waiting = Waiting(&self.waiting);
        Arc::new(Lease {
            gate: Arc::clone(&self.gate),
            reader: Mutex::new(Some(Arc::clone(&self.gate).read_owned().await)),
        })
    }
    /// Local entry backlog, not a completeness or promotion certificate.
    pub fn waiting_operations(&self) -> usize {
        self.waiting.load(Ordering::Acquire)
    }
    /// A local interruption veto, not proof that every writer participates.
    /// It cannot be reset while this instance is running.
    pub fn healthy_for_checkpoint(&self) -> bool {
        !self.interrupted.load(Ordering::Acquire)
    }
    async fn complete<F: Future>(&self, lease: Arc<Lease>, future: F) -> F::Output {
        let mut completion = Completion {
            _lease: Arc::clone(&lease),
            interrupted: Arc::clone(&self.interrupted),
            completed: false,
        };
        let result = OPERATION.scope(lease, future).await;
        completion.completed = true;
        result
    }
    /// Nested work shares its instance's admitted lease. It must not queue a
    /// second reader behind a waiting checkpoint writer while holding the first.
    pub async fn run<F: Future>(&self, future: F) -> F::Output {
        self.complete(self.lease().await, future).await
    }
    /// Capture the current lease before spawning. An owned publication worker
    /// can outlive a cancelled caller without leaving the checkpoint drain.
    pub fn spawn<F>(&self, future: F) -> JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        let inherited = self.inherited();
        let operations = self.clone();
        tokio::spawn(async move {
            let lease = match inherited {
                Some(lease) => lease,
                None => operations.lease().await,
            };
            operations.complete(lease, future).await
        })
    }
    /// For the body of the request this is called in, before its handler runs.
    pub(crate) fn body_wait(&self) -> BodyWait {
        let lease = self.inherited();
        let holders = lease.as_ref().map_or(0, Arc::strong_count);
        BodyWait { operations: self.clone(), lease, holders }
    }
    /// Drain participating operations and hold new ones until the guard drops.
    /// Cancellation removes a queued pause; dropping the guard resumes admission.
    /// This alone says nothing about unregistered writers or copied state.
    pub async fn quiesce(&self) -> Result<Quiescent, PauseError> {
        if self.inherited().is_some() {
            return Err(PauseError::FromOperation);
        }
        let paused = Quiescent {
            _writer: Arc::clone(&self.gate).write_owned().await,
        };
        if !self.healthy_for_checkpoint() {
            return Err(PauseError::InterruptedOperation);
        }
        Ok(paused)
    }
}

/// A request that waits for its next bytes changes nothing, so a checkpoint does
/// not wait for it. Otherwise a slow upload, or anybody who begins a request and
/// never finishes it, would make every live backup give up.
///
/// The handler must do nothing else while it reads its body.
pub(crate) struct BodyWait {
    operations: InstanceOperations,
    lease: Option<Arc<Lease>>,
    /// Who held the lease before the handler ran. More than that: something the
    /// handler started is still at work, and the checkpoint has to wait for it.
    holders: usize,
}
/// Back to work in every case: also when the wait is given up half way.
struct Aside<'a>(Option<&'a Lease>);
impl Drop for Aside<'_> {
    fn drop(&mut self) {
        let Some(lease) = self.0 else { return };
        match Arc::clone(&lease.gate).try_read_owned() {
            Ok(reader) => drop(lease.hold(Some(reader))),
            Err(_) => tracing::warn!("a request was given up while a checkpoint ran"),
        }
    }
}

impl BodyWait {
    /// The result of `bytes`. `paused` is called if a checkpoint has to be waited for.
    pub(crate) async fn until<F: Future>(&self, bytes: F, paused: impl FnOnce()) -> F::Output {
        let mut bytes = std::pin::pin!(bytes);
        if let std::task::Poll::Ready(there) = futures::poll!(bytes.as_mut()) {
            return there;
        }
        let Some(lease) = self.lease.as_ref().filter(|lease| Arc::strong_count(lease) <= self.holders) else {
            return bytes.await;
        };
        let mut aside = Aside(Some(lease));
        drop(lease.hold(None));
        let there = bytes.await;
        match Arc::clone(&lease.gate).try_read_owned() {
            Ok(reader) => drop(lease.hold(Some(reader))),
            Err(_) => {
                paused();
                self.operations.waiting.fetch_add(1, Ordering::AcqRel);
                let _waiting = Waiting(&self.operations.waiting);
                let reader = Arc::clone(&lease.gate).read_owned().await;
                lease.hold(Some(reader));
            }
        }
        aside.0 = None;
        there
    }
}

/// The same for routes whose body has no rules of its own (`signed_in_body_middleware`).
pub async fn body_steps_aside(
    axum::extract::State(state): axum::extract::State<Arc<crate::state::AppState>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let wait = state.instance_operations.body_wait();
    let (parts, body) = request.into_parts();
    let bytes = futures::stream::unfold((body.into_data_stream(), wait), |(mut body, wait)| async move {
        let part = wait.until(futures::StreamExt::next(&mut body), || {}).await?;
        Some((part, (body, wait)))
    });
    next.run(axum::extract::Request::from_parts(parts, axum::body::Body::from_stream(bytes))).await
}

/// The same for the live connection (`/socket.io/`), whose layer answers before
/// the router. While that layer waits for bytes it does nothing else: it hands
/// over each packet that is complete before it reads on, and what a packet
/// starts runs in tasks that ask for admission themselves.
pub async fn live_body_steps_aside(
    state: axum::extract::State<Arc<crate::state::AppState>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    if request.method() == axum::http::Method::POST && request.uri().path().starts_with("/socket.io") {
        body_steps_aside(state, request, next).await
    } else {
        next.run(request).await
    }
}

/// Own an admitted callback to completion even if its dispatcher disappears.
/// Otherwise a cancelled handler could drop admission while its submitted
/// sequencer command continues committing without a checkpoint participant.
pub async fn scoped<F>(operations: InstanceOperations, future: F) -> F::Output
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    operations
        .spawn(future)
        .await
        .expect("admitted callback failed")
}

pub async fn middleware(
    axum::extract::State(state): axum::extract::State<Arc<crate::state::AppState>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    match state.instance_operations.spawn(next.run(request)).await {
        Ok(response) => response,
        Err(error) => {
            tracing::error!(%error, "admitted HTTP handler failed");
            axum::response::IntoResponse::into_response((
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "Request could not complete",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::sync::{mpsc, oneshot};

    async fn waiting_pause(operations: &InstanceOperations) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while operations.gate.try_read().is_ok() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn pause_drains_admitted_work_and_holds_new_work_until_release() {
        let operations = InstanceOperations::default();
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let task = operations.spawn(async move {
            entered_tx.send(()).unwrap();
            release_rx.await.unwrap();
        });
        entered_rx.await.unwrap();
        let pause_gate = operations.clone();
        let pause = tokio::spawn(async move { pause_gate.quiesce().await.unwrap() });
        waiting_pause(&operations).await;
        assert!(!pause.is_finished());
        release_tx.send(()).unwrap();
        task.await.unwrap();
        let paused = pause.await.unwrap();
        let (next_tx, mut next_rx) = oneshot::channel();
        let next = operations.spawn(async move {
            next_tx.send(()).unwrap();
        });
        tokio::task::yield_now().await;
        assert!(matches!(
            next_rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        drop(paused);
        next_rx.await.unwrap();
        next.await.unwrap();
    }

    /// What a request does here: an operation in an operation, and a handler that
    /// reads its body.
    fn request<F: Future<Output = ()> + Send + 'static>(
        operations: &InstanceOperations,
        handler: impl FnOnce(BodyWait) -> F + Send + 'static,
    ) -> JoinHandle<()> {
        let inner = operations.clone();
        operations.spawn(async move {
            let nested = inner.clone();
            inner.spawn(async move { handler(nested.body_wait()).await }).await.unwrap();
        })
    }

    #[tokio::test]
    async fn a_checkpoint_does_not_wait_for_bytes_that_have_not_come() {
        let operations = InstanceOperations::default();
        let (bytes_tx, mut bytes_rx) = mpsc::unbounded_channel::<()>();
        let (seen_tx, mut seen_rx) = mpsc::unbounded_channel();
        let slow = request(&operations, move |body| async move {
            loop {
                let mut paused = false;
                if body.until(bytes_rx.recv(), || paused = true).await.is_none() { return; }
                seen_tx.send(paused).unwrap();
            }
        });
        bytes_tx.send(()).unwrap();
        assert!(!seen_rx.recv().await.unwrap());
        let paused = tokio::time::timeout(Duration::from_secs(2), operations.quiesce()).await.unwrap().unwrap();
        // Its bytes come during the checkpoint: it works with them only afterwards.
        bytes_tx.send(()).unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(seen_rx.try_recv().is_err());
        drop(paused);
        assert!(seen_rx.recv().await.unwrap());
        drop(bytes_tx);
        slow.await.unwrap();
        assert!(operations.healthy_for_checkpoint() && operations.waiting_operations() == 0);
    }

    #[tokio::test]
    async fn a_checkpoint_waits_for_what_a_waiting_request_has_started() {
        let operations = InstanceOperations::default();
        let (done_tx, done_rx) = oneshot::channel::<()>();
        let (waits_tx, waits_rx) = oneshot::channel();
        let inner = operations.clone();
        let slow = request(&operations, move |body| async move {
            inner.spawn(async move { done_rx.await.unwrap() });
            waits_tx.send(()).unwrap();
            body.until(std::future::pending::<()>(), || {}).await;
        });
        waits_rx.await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(tokio::time::timeout(Duration::from_millis(100), operations.quiesce()).await.is_err());
        drop(done_tx);
        slow.abort();
    }

    #[tokio::test]
    async fn a_wait_that_is_given_up_is_work_again() {
        let operations = InstanceOperations::default();
        let (up_tx, up_rx) = oneshot::channel();
        let (end_tx, end_rx) = oneshot::channel::<()>();
        let slow = request(&operations, move |body| async move {
            let given_up = tokio::time::timeout(Duration::from_millis(20), body.until(std::future::pending::<()>(), || {})).await;
            assert!(given_up.is_err());
            up_tx.send(()).unwrap();
            end_rx.await.unwrap();
        });
        up_rx.await.unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(100), operations.quiesce()).await.is_err());
        end_tx.send(()).unwrap();
        slow.await.unwrap();
        operations.quiesce().await.unwrap();
    }

    #[tokio::test]
    async fn nested_operations_finish_even_with_a_checkpoint_waiting() {
        let operations = InstanceOperations::default();
        let (entered_tx, entered_rx) = oneshot::channel();
        let (nested_tx, nested_rx) = oneshot::channel();
        let nested_gate = operations.clone();
        let active = operations.spawn(async move {
            entered_tx.send(()).unwrap();
            nested_rx.await.unwrap();
            nested_gate.run(async {}).await;
        });
        entered_rx.await.unwrap();
        let pause_gate = operations.clone();
        let pause = tokio::spawn(async move { pause_gate.quiesce().await.unwrap() });
        waiting_pause(&operations).await;
        nested_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), active)
            .await
            .unwrap()
            .unwrap();
        drop(pause.await.unwrap());
    }

    #[tokio::test]
    async fn detached_worker_retains_the_admission_after_its_caller_is_cancelled() {
        let operations = InstanceOperations::default();
        let (worker_tx, mut worker_rx) = mpsc::channel(1);
        let (release_tx, release_rx) = oneshot::channel();
        let spawn_gate = operations.clone();
        let caller = operations.spawn(async move {
            let worker = spawn_gate.spawn(async move {
                release_rx.await.unwrap();
            });
            worker_tx.send(worker).await.unwrap();
            std::future::pending::<()>().await;
        });
        let worker = worker_rx.recv().await.unwrap();
        caller.abort();
        assert!(caller.await.unwrap_err().is_cancelled());
        let pause_gate = operations.clone();
        let pause = tokio::spawn(async move { pause_gate.quiesce().await });
        waiting_pause(&operations).await;
        assert!(!pause.is_finished());
        release_tx.send(()).unwrap();
        worker.await.unwrap();
        assert!(matches!(
            pause.await.unwrap(),
            Err(PauseError::InterruptedOperation)
        ));
        assert!(!operations.healthy_for_checkpoint());
    }

    #[tokio::test]
    async fn cancelling_a_queued_pause_restores_admission() {
        let operations = InstanceOperations::default();
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let active = operations.spawn(async move {
            entered_tx.send(()).unwrap();
            release_rx.await.unwrap();
        });
        entered_rx.await.unwrap();
        let pause_gate = operations.clone();
        let pause = tokio::spawn(async move { pause_gate.quiesce().await.unwrap() });
        waiting_pause(&operations).await;
        pause.abort();
        assert!(pause.await.unwrap_err().is_cancelled());
        tokio::time::timeout(Duration::from_secs(2), operations.run(async {}))
            .await
            .unwrap();
        release_tx.send(()).unwrap();
        active.await.unwrap();
    }

    #[tokio::test]
    async fn pause_inside_an_operation_refuses_instead_of_deadlocking() {
        let operations = InstanceOperations::default();
        operations
            .run(async {
                assert!(operations.quiesce().await.is_err());
            })
            .await;
    }

    #[tokio::test]
    async fn another_instance_does_not_inherit_this_instances_lease() {
        let first = InstanceOperations::default();
        let second = InstanceOperations::default();
        let paused = second.quiesce().await.unwrap();
        first
            .run(async {
                assert!(
                    tokio::time::timeout(Duration::from_millis(20), second.run(async {}))
                        .await
                        .is_err()
                );
                assert!(second.inherited().is_none());
            })
            .await;
        drop(paused);
        second.run(async {}).await;
    }

    #[tokio::test]
    async fn cancelling_queued_work_removes_it_from_the_backlog() {
        let operations = InstanceOperations::default();
        let paused = operations.quiesce().await.unwrap();
        let queued = operations.spawn(async {
            panic!("cancelled work must never run");
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while operations.waiting_operations() != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        queued.abort();
        assert!(queued.await.unwrap_err().is_cancelled());
        assert_eq!(operations.waiting_operations(), 0);
        drop(paused);
        operations.run(async {}).await;
    }

    #[tokio::test]
    async fn a_panicking_admitted_worker_vetoes_later_checkpoints() {
        let operations = InstanceOperations::default();
        let failed = operations.spawn(async { panic!("fixture operation panic") });
        assert!(failed.await.unwrap_err().is_panic());
        assert!(!operations.healthy_for_checkpoint());
        assert!(matches!(
            operations.quiesce().await,
            Err(PauseError::InterruptedOperation)
        ));
        // Ordinary admission remains available; checkpoint certification is
        // vetoed until a new process reconstructs and validates the state.
        operations.run(async {}).await;
        assert!(!operations.healthy_for_checkpoint());
        assert!(InstanceOperations::default().healthy_for_checkpoint());
    }

    #[tokio::test]
    async fn cancelling_borrowed_work_vetoes_a_waiting_pause_before_releasing_admission() {
        let operations = InstanceOperations::default();
        let borrowed = operations.clone();
        let (entered_tx, entered_rx) = oneshot::channel();
        let active = tokio::spawn(async move {
            borrowed
                .run(async {
                    entered_tx.send(()).unwrap();
                    std::future::pending::<()>().await;
                })
                .await;
        });
        entered_rx.await.unwrap();
        let pause_gate = operations.clone();
        let pause = tokio::spawn(async move { pause_gate.quiesce().await });
        waiting_pause(&operations).await;
        active.abort();
        assert!(active.await.unwrap_err().is_cancelled());
        assert!(matches!(
            pause.await.unwrap(),
            Err(PauseError::InterruptedOperation)
        ));
    }

    #[tokio::test]
    async fn an_ordinary_error_result_does_not_mark_work_as_interrupted() {
        let operations = InstanceOperations::default();
        assert_eq!(
            operations
                .run(async { Err::<(), _>("validation refused") })
                .await,
            Err("validation refused")
        );
        assert!(operations.healthy_for_checkpoint());
        drop(operations.quiesce().await.unwrap());
    }

    #[tokio::test]
    async fn a_cancelled_callback_dispatcher_does_not_release_its_running_work() {
        let operations = InstanceOperations::default();
        let callback_gate = operations.clone();
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let (finished_tx, finished_rx) = oneshot::channel();
        let dispatcher = tokio::spawn(scoped(callback_gate, async move {
            entered_tx.send(()).unwrap();
            release_rx.await.unwrap();
            finished_tx.send(()).unwrap();
        }));
        entered_rx.await.unwrap();
        dispatcher.abort();
        assert!(dispatcher.await.unwrap_err().is_cancelled());
        let pause_gate = operations.clone();
        let pause = tokio::spawn(async move { pause_gate.quiesce().await.unwrap() });
        waiting_pause(&operations).await;
        assert!(!pause.is_finished());
        release_tx.send(()).unwrap();
        finished_rx.await.unwrap();
        drop(
            tokio::time::timeout(Duration::from_secs(2), pause)
                .await
                .unwrap()
                .unwrap(),
        );
    }
}
