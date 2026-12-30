/// Tells every signed-in window that the server goes down soon (`crate::downtime`), or, with
/// `null`, that it does not after all. A window that opens later reads the same in `init`.
const SERVER_DOWNTIME: &str = "server-downtime";

pub(crate) fn send_downtime(app: &AppState) {
    // `io.sockets()` panics while the namespace is not there yet.
    let Some(io) = app.socket_io().and_then(|io| io.of("/")) else { return };
    let notice = app.downtime.held();
    let payload = json!({ "downtime": notice.view() });
    for device in io.sockets() {
        if device.extensions.get::<SioIdentity>().is_some() {
            let _ = device.emit(SERVER_DOWNTIME, &payload);
        }
    }
}
