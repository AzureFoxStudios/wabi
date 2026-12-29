/// Tells the owner's open windows to read the table of AIs again. It says nothing about what
/// changed: the table asks for itself, and only the owner gets an answer.
const AI_LIST_CHANGED: &str = "ai-list-changed";
/// One act saves several things, and one look afterwards shows them all.
const AI_LIST_GATHER: std::time::Duration = std::time::Duration::from_millis(200);
/// So long at least between two signals, however much happens.
const AI_LIST_REST: std::time::Duration = std::time::Duration::from_millis(800);

/// On a task of its own, as `announce_room_changes`: nobody who changes something waits for it.
fn announce_ai_changes(app: &Arc<AppState>) {
    let mut news = crate::ai_news::listen();
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        while news.changed().await.is_ok() {
            tokio::time::sleep(AI_LIST_GATHER).await;
            // Before the sending: what happens during it is news again.
            news.mark_unchanged();
            let Some(state) = app.upgrade() else { return };
            tell_owner_of_ai_change(&state).await;
            drop(state);
            tokio::time::sleep(AI_LIST_REST).await;
        }
    });
}

async fn tell_owner_of_ai_change(state: &AppState) {
    // `io.sockets()` panics while the namespace is not there yet.
    let Some(io) = state.socket_io().and_then(|io| io.of("/")) else { return };
    let Some(owner) = *state.owner_user_id.read().await else { return };
    for device in io.sockets() {
        if device.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == owner && !identity.is_guest) {
            let _ = device.emit(AI_LIST_CHANGED, &json!({}));
        }
    }
}
