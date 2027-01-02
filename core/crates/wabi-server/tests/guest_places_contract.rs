//! Guests: a lost line costs nobody their place, it waits a day, and a guest who
//! stays becomes a member with the same account. Who may stay follows the join
//! rules of that moment, the same as a new account.
#[path = "fixtures/ai_space_server.rs"]
#[allow(dead_code)]
mod server;
#[path = "fixtures/socket_client.rs"]
mod socket_client;

use axum::{body::Body, extract::ConnectInfo, http::{Request, StatusCode}, Router};
use serde_json::{json, Value};
use server::Server;
use socket_client::Client;
use std::{net::SocketAddr, time::Duration};
use wabi_server::socketio::{reap_disconnected_guests_at, SioState};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const PASSWORD: &str = "Local-fixture-only-3200!";
const HOUR: i64 = 3_600_000_000;

struct Guest { id: u64, access: String, refresh: String }
impl Guest {
    fn bearer(&self) -> String { format!("Bearer {}", self.access) }
}

fn rules(s: &Server, policy: Value) {
    std::fs::write(s.dir.path().join("admin_policies.json"), json!({ "auth_policy": policy }).to_string()).unwrap();
}
fn open(s: &Server) { rules(s, json!({"mode": "open", "allowGuest": true, "allowRegister": true})); }

/// A request from a home, with or without a sign-in.
async fn ask(s: &Server, path: &str, credential: &str, body: Value) -> (StatusCode, Value) {
    let peer: SocketAddr = "192.0.2.77:4000".parse().unwrap();
    let mut request = Request::post(path).extension(ConnectInfo(peer)).header("content-type", "application/json");
    if !credential.is_empty() { request = request.header("authorization", credential); }
    let (status, bytes) = s.raw(request.body(Body::from(body.to_string())).unwrap()).await;
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}
fn pair(body: &Value) -> Guest {
    let text = |field: &str| body[field].as_str().unwrap_or_else(|| panic!("no {field}: {body}")).to_owned();
    Guest { id: body["user"]["id"].as_u64().unwrap(), access: text("accessToken"), refresh: text("refreshToken") }
}
async fn visit(s: &Server, name: &str) -> Guest {
    s.state.guest_rate_limiter.write().await.clear();
    let (status, body) = ask(s, "/auth/guest", "", json!({"username": name})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    pair(&body)
}
async fn keep(s: &Server, guest: &Guest, more: Value) -> (StatusCode, Value) {
    s.state.registration_rate_limiter.write().await.clear();
    let mut body = json!({"password": PASSWORD});
    body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    ask(s, "/auth/keep-place", &guest.bearer(), body).await
}
async fn invitation(s: &Server, wanted: Value) -> (String, String) {
    let (status, made) = s.call("POST", "/invites", &s.bearer(s.owner), wanted).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    (made["id"].as_str().unwrap().into(), made["token"].as_str().unwrap().into())
}
async fn exists(s: &Server, guest: &Guest) -> bool { s.state.wdb.get_user(guest.id).await.unwrap().is_some() }
/// The minute sweep, so much later.
async fn sweep(s: &Server, later: i64) -> usize {
    let state = SioState {
        app: s.state.clone(),
        connected_users: Default::default(),
        voice_channels: Default::default(),
        group_call_sessions: Default::default(),
        breakout_rooms: Default::default(),
        roster_cache: Default::default(),
        event_budgets: Default::default(),
    };
    reap_disconnected_guests_at(&state, chrono::Utc::now().timestamp_micros() + later).await
}
fn live(s: &Server) -> Router {
    s.app.clone().layer(wabi_server::socketio::create_socket_layer(s.state.clone()))
}
async fn gone(client: &Client) {
    client.leave().await;
    while wabi_server::socketio::shared_connected_users().read().await.contains_key(&client.socket_id) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    // What the server does after it has crossed them off.
    tokio::time::sleep(Duration::from_millis(150)).await;
}
/// What somebody who connects now is told about this account in the list of people.
async fn in_the_list(app: &Router, bearer: &str, id: u64) -> Option<Value> {
    let (client, _) = Client::knock(app, bearer).await;
    client.emit("join", json!("ignored")).await;
    let mut client = client;
    let init = client.event("init").await;
    client.leave().await;
    init["serverMembers"].as_array().unwrap().iter().find(|one| one["dbUserId"] == json!(id)).cloned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_guest_who_loses_the_line_finds_the_same_place_for_a_day() {
    let s = Server::start().await;
    open(&s);
    let app = live(&s);
    let guest = visit(&s, "visitor").await;
    let owner = s.bearer(s.owner);
    let line = Client::connect(&app, &guest.bearer()).await;
    assert_ne!(in_the_list(&app, &owner, guest.id).await.unwrap()["nameOnly"], true, "here they are somebody to see");

    gone(&line).await;
    assert!(exists(&s, &guest).await, "a lost line ends nothing");
    let listed = in_the_list(&app, &owner, guest.id).await.unwrap();
    assert_eq!((&listed["nameOnly"], &listed["status"]), (&json!(true), &json!("offline")), "only a name meanwhile: {listed}");
    let (_, users) = s.get("/users", &owner).await;
    assert!(!users.as_array().unwrap().iter().any(|one| one["user_id"] == json!(guest.id) || one["userId"] == json!(guest.id)), "{users}");

    // Hours later: the same account, over the sign-in that was renewed.
    assert_eq!(sweep(&s, HOUR).await, 0);
    assert_eq!(sweep(&s, 20 * HOUR).await, 0);
    let (status, body) = ask(&s, "/auth/refresh", "", json!({"refreshToken": guest.refresh})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let back = pair(&body);
    assert_eq!(back.id, guest.id);
    let line = Client::connect(&app, &back.bearer()).await;
    assert_ne!(in_the_list(&app, &owner, guest.id).await.unwrap()["nameOnly"], true);
    assert_eq!(sweep(&s, 30 * HOUR).await, 0, "who is here is not away");
    // The day starts again when they leave again.
    gone(&line).await;
    assert_eq!(sweep(&s, 31 * HOUR).await, 0);
    assert_eq!(sweep(&s, 54 * HOUR).await, 0);
    assert_eq!(sweep(&s, 55 * HOUR).await, 1);
    assert!(!exists(&s, &guest).await);
    assert_eq!(ask(&s, "/auth/refresh", "", json!({"refreshToken": back.refresh})).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_guest_who_signs_out_or_is_signed_out_leaves_nothing_behind() {
    let s = Server::start().await;
    open(&s);
    let app = live(&s);
    // Out by themselves, in either order of the two.
    for connection_first in [false, true] {
        let guest = visit(&s, "visitor").await;
        let line = Client::connect(&app, &guest.bearer()).await;
        if connection_first { gone(&line).await; }
        assert_eq!(ask(&s, "/auth/logout", &guest.bearer(), json!(null)).await.0, StatusCode::OK);
        if !connection_first { gone(&line).await; }
        // At the latest the next sweep takes them; a fresh account has five minutes first.
        sweep(&s, HOUR / 10).await;
        assert!(!exists(&s, &guest).await, "connection first: {connection_first}");
    }
    // Signed out everywhere by somebody else.
    let guest = visit(&s, "sent-away").await;
    s.state.revoke_user(guest.id as i64).await.unwrap();
    assert_eq!(sweep(&s, HOUR / 10).await, 1);
    // Guests are not welcome any more, while this one was away.
    let guest = visit(&s, "late").await;
    assert_eq!(sweep(&s, HOUR / 10).await, 0);
    rules(&s, json!({"mode": "open", "allowGuest": false}));
    assert_eq!(sweep(&s, HOUR / 10).await, 1);
    assert!(!exists(&s, &guest).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_guest_who_keeps_the_place_is_the_same_account_as_a_member() {
    let s = Server::start().await;
    open(&s);
    let app = live(&s);
    let guest = visit(&s, "Mia").await;
    let room = s.room("hall", ChannelKind::Text).await;
    s.state.wdb.add_channel_member(&room, guest.id, wabidb::domain::MemberRole::Member).await.unwrap();
    let message = s.state.wdb.send_message(&room, guest.id, "hello from a guest", false, &[]).await.unwrap();
    let mut line = Client::connect(&app, &guest.bearer()).await;

    assert_eq!(keep(&s, &guest, json!({"password": "short"})).await.0, StatusCode::BAD_REQUEST);
    // The server remembers the list of people for half a minute.
    assert_eq!(in_the_list(&app, &s.bearer(s.owner), guest.id).await.unwrap()["isRegistered"], json!(false));
    let (status, body) = keep(&s, &guest, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(in_the_list(&app, &s.bearer(s.moderator), guest.id).await.unwrap()["isRegistered"], json!(true), "nobody gets the old list");
    assert_eq!((&body["user"]["isRegistered"], &body["user"]["username"]), (&json!(true), &json!("Mia")), "{body}");
    let member = pair(&body);
    assert_eq!(member.id, guest.id);
    assert!(line.saw("auth-revoked").await == false, "the connection they are on stays until the app takes the new one");

    // The same in their own list: number, message and room are theirs.
    let row = s.state.wdb.get_user(guest.id).await.unwrap().unwrap();
    assert!(!row.password_hash.is_empty() && !row.password_hash.contains(PASSWORD));
    assert!(s.state.wdb.list_channel_members(&room).await.unwrap().iter().any(|one| one.user_id == guest.id));
    let written = s.state.wdb.get_message_typed(&message).await.unwrap().unwrap();
    assert_eq!(written.author_user_id, guest.id);
    let (status, me) = s.get("/user/me", &member.bearer()).await;
    assert_eq!((status, &me["username"]), (StatusCode::OK, &json!("Mia")), "{me}");
    // What a guest may not do, they may now.
    assert_eq!(s.call("POST", "/auth/stepup", &member.bearer(), json!({"password": PASSWORD})).await.0, StatusCode::OK);

    // They sign in with the name and the password, on any device.
    let (status, again) = ask(&s, "/auth/login", "", json!({"username": "Mia", "password": PASSWORD})).await;
    assert_eq!((status, &again["user"]["id"]), (StatusCode::OK, &json!(guest.id)), "{again}");
    // Nobody renews the visit, and a second try says that it is done. Another window of the guest hears why.
    let (status, said) = ask(&s, "/auth/refresh", "", json!({"refreshToken": guest.refresh})).await;
    assert_eq!((status, said["error"].as_str().unwrap().contains("This place is kept already")), (StatusCode::UNAUTHORIZED, true), "{said}");
    // The access token they kept it with ends by itself within a quarter of an hour. Until then it gets
    // no step-up and changes no password, even with the right one.
    assert_eq!(s.get("/user/me", &guest.bearer()).await.0, StatusCode::OK);
    assert!(!s.call("POST", "/auth/stepup", &guest.bearer(), json!({"password": PASSWORD})).await.0.is_success());
    assert!(!s.call("POST", "/auth/change-password", &guest.bearer(), json!({"currentPassword": PASSWORD, "newPassword": "Another-fixture-3200!"})).await.0.is_success());
    assert_eq!(keep(&s, &guest, json!({})).await.0, StatusCode::CONFLICT);
    assert_eq!(keep(&s, &member, json!({})).await.0, StatusCode::CONFLICT, "a member has one already");
    assert_eq!(ask(&s, "/auth/login", "", json!({"username": "Mia", "password": PASSWORD})).await.0, StatusCode::OK);

    // No sweep takes them, however long they stay away, nor does a closing for guests.
    gone(&line).await;
    sweep(&s, HOUR).await;
    rules(&s, json!({"mode": "closed"}));
    sweep(&s, 1000 * HOUR).await;
    assert!(exists(&s, &guest).await);
    assert_eq!(ask(&s, "/auth/login", "", json!({"username": "Mia", "password": PASSWORD})).await.0, StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn who_may_stay_follows_the_join_rules_of_that_moment() {
    let s = Server::start().await;
    open(&s);
    let (_, visitor) = (0, visit(&s, "visitor").await);
    for closed in [json!({"mode": "closed", "allowGuest": true}), json!({"mode": "open", "allowRegister": false, "allowGuest": true}), json!({"mode": "invite"})] {
        rules(&s, closed.clone());
        assert_eq!(keep(&s, &visitor, json!({})).await.0, StatusCode::FORBIDDEN, "{closed}");
    }
    std::fs::write(s.dir.path().join("admin_policies.json"), "not json").unwrap();
    assert!(!keep(&s, &visitor, json!({})).await.0.is_success(), "a rule nobody can read lets nobody in");
    assert!(s.state.wdb.get_user(visitor.id).await.unwrap().unwrap().password_hash.is_empty());

    // With an invitation, where one is needed. It counts like a new account does.
    rules(&s, json!({"mode": "invite"}));
    let (id, token) = invitation(&s, json!({"for": "Whoever visits", "expiresInHours": 24})).await;
    let (back, back_token) = invitation(&s, json!({"expiresInHours": 24})).await;
    assert_eq!(s.call("DELETE", &format!("/invites/{back}"), &s.bearer(s.owner), json!(null)).await.0, StatusCode::OK);
    for wrong in [back_token, "ab".repeat(32)] {
        assert_eq!(keep(&s, &visitor, json!({"inviteToken": wrong})).await.0, StatusCode::FORBIDDEN);
    }
    let (status, body) = keep(&s, &visitor, json!({"inviteToken": token})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, list) = s.get("/invites", &s.bearer(s.owner)).await;
    let row = list["invites"].as_array().unwrap().iter().find(|one| one["id"] == json!(id)).unwrap().clone();
    assert_eq!((&row["state"], &row["joined"][0]["userId"]), (&json!("used"), &json!(visitor.id)), "{row}");

    // The link is used up; another guest doesn't get in with it, and stays a guest.
    open(&s);
    let other = visit(&s, "other").await;
    assert_eq!(keep(&s, &other, json!({"inviteToken": token})).await.0, StatusCode::FORBIDDEN);
    assert!(s.state.wdb.get_user(other.id).await.unwrap().unwrap().password_hash.is_empty());

    // Raid mode asks everybody for an invitation.
    let (status, body) = s.call("PUT", "/server-center/raid-mode", &s.bearer(s.owner),
        json!({"minutes": 30, "guestDeparture": {"mode": "notice", "graceMinutes": 5}})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(keep(&s, &other, json!({})).await.0, StatusCode::FORBIDDEN);
    let (_, token) = invitation(&s, json!({"expiresInHours": 24})).await;
    assert_eq!(keep(&s, &other, json!({"inviteToken": token})).await.0, StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nobody_keeps_a_place_that_is_not_theirs_any_more() {
    let s = Server::start().await;
    open(&s);
    let (_, token) = invitation(&s, json!({"expiresInHours": 24})).await;
    // Signed out, sent away or banned: no password, and the invitation is not used up.
    let out = visit(&s, "out").await;
    assert_eq!(ask(&s, "/auth/logout", &out.bearer(), json!(null)).await.0, StatusCode::OK);
    let away = visit(&s, "away").await;
    s.state.revoke_user(away.id as i64).await.unwrap();
    for guest in [&out, &away] {
        assert_eq!(keep(&s, guest, json!({"inviteToken": token})).await.0, StatusCode::UNAUTHORIZED);
        assert!(s.state.wdb.get_user(guest.id).await.unwrap().unwrap().password_hash.is_empty());
    }
    assert_eq!(ask(&s, "/auth/keep-place", "", json!({"password": PASSWORD})).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(ask(&s, "/auth/keep-place", &s.bot_key, json!({"password": PASSWORD})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(keep(&s, &pair(&json!({"user": {"id": 0}, "accessToken": away.refresh, "refreshToken": ""})), json!({})).await.0, StatusCode::UNAUTHORIZED);
    let good = visit(&s, "good").await;
    // Two presses at once: one account, one password, one place of the invitation.
    let (first, second) = tokio::join!(keep(&s, &good, json!({"inviteToken": token})), keep(&s, &good, json!({"inviteToken": token})));
    let mut said = [first.0.as_u16(), second.0.as_u16()];
    said.sort_unstable();
    assert_eq!(said, [200, 409], "the slower one hears that the place is kept, not that the invitation is used up: {} {}", first.1, second.1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn keeping_the_place_ends_every_other_token_of_the_visit() {
    let s = Server::start().await;
    open(&s);
    let first = visit(&s, "visitor").await;
    let (status, body) = ask(&s, "/auth/refresh", "", json!({"refreshToken": first.refresh})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let second = pair(&body);
    assert_eq!(s.get("/user/me", &first.bearer()).await.0, StatusCode::OK);
    assert_eq!(keep(&s, &second, json!({})).await.0, StatusCode::OK);
    assert_eq!(s.get("/user/me", &first.bearer()).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn staff_send_a_guest_away_for_good() {
    let s = Server::start().await;
    open(&s);
    let app = live(&s);
    let end = |id: u64| format!("/admin/guests/{id}/end");
    let here = visit(&s, "here").await;
    let waiting = visit(&s, "waiting").await;
    let line = Client::connect(&app, &here.bearer()).await;
    let room = s.room("hall", ChannelKind::Text).await;
    s.state.wdb.add_channel_member(&room, here.id, wabidb::domain::MemberRole::Member).await.unwrap();
    let message = s.state.wdb.send_message(&room, here.id, "hello", false, &[]).await.unwrap();
    for nobody in [s.bearer(s.moderator), s.bearer(s.member), waiting.bearer(), s.bot_key.clone()] {
        assert!(matches!(s.call("POST", &end(here.id), &nobody, json!({})).await.0, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED));
    }
    assert!(exists(&s, &here).await);
    for guest in [&here, &waiting] {
        let (status, body) = s.call("POST", &end(guest.id), &s.bearer(s.admin), json!({})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(!exists(&s, guest).await, "at once, no place waits");
        assert_eq!(ask(&s, "/auth/refresh", "", json!({"refreshToken": guest.refresh})).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(s.get("/user/me", &guest.bearer()).await.0, StatusCode::UNAUTHORIZED);
    }
    drop(line);
    assert!(s.state.wdb.get_message_typed(&message).await.unwrap().is_some(), "what they wrote in a room stays");
    // Nobody else goes that way, and nobody twice.
    for other in [s.member, s.owner, s.bot, here.id, 0] {
        assert_eq!(s.call("POST", &end(other), &s.bearer(s.owner), json!({})).await.0, StatusCode::CONFLICT);
    }
    assert!(s.state.wdb.get_user(s.member).await.unwrap().is_some());
    assert_eq!(s.get("/user/me", &s.bearer(s.member)).await.0, StatusCode::OK);
}

/// The line breaks right after the invitation was used. The server goes on by itself
/// (`instance_operations::middleware`), so a used link always has its account.
mod the_line_breaks_in_the_middle {
    use super::*;
    use tower::ServiceExt;

    fn press(app: &Router, path: &str, credential: &str, body: Value) -> tokio::task::JoinHandle<()> {
        let peer: SocketAddr = "192.0.2.77:4000".parse().unwrap();
        let mut request = Request::post(path).extension(ConnectInfo(peer)).header("content-type", "application/json");
        if !credential.is_empty() { request = request.header("authorization", credential); }
        let (app, request) = (app.clone(), request.body(Body::from(body.to_string())).unwrap());
        tokio::spawn(async move { let _ = app.oneshot(request).await; })
    }
    async fn until(what: &str, mut done: impl AsyncFnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(20), async { while !done().await { tokio::time::sleep(Duration::from_millis(2)).await; } })
            .await.unwrap_or_else(|_| panic!("never: {what}"));
    }
    async fn row(s: &Server, id: &str) -> Value {
        let (_, list) = s.get("/invites", &s.bearer(s.owner)).await;
        list["invites"].as_array().unwrap().iter().find(|one| one["id"] == json!(id)).unwrap().clone()
    }
    /// From the file: a request would wait behind what is held up here.
    fn used(s: &Server, id: &str) -> bool {
        let file: Value = serde_json::from_slice(&std::fs::read(s.dir.path().join("join-invites-v1.json")).unwrap()).unwrap();
        file["grants"].as_array().unwrap().iter().any(|one| one["id"] == json!(id) && one["consumed"] == json!(true))
    }
    async fn finished(state: &wabi_server::state::AppState) { drop(state.instance_operations.quiesce().await.unwrap()); }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_kept_place_is_kept() {
        let s = Server::start().await;
        open(&s);
        let guest = visit(&s, "Mia").await;
        let (id, token) = invitation(&s, json!({"expiresInHours": 24})).await;
        // The password can't be written yet.
        let hold = s.state.revocations.clone().read_owned().await;
        let caller = press(&s.app, "/auth/keep-place", &guest.bearer(), json!({"password": PASSWORD, "inviteToken": token}));
        until("the invitation is used", async || used(&s, &id)).await;
        caller.abort();
        let _ = caller.await;
        assert!(s.state.wdb.get_user(guest.id).await.unwrap().unwrap().password_hash.is_empty());
        drop(hold);
        finished(&s.state).await;
        assert!(!s.state.wdb.get_user(guest.id).await.unwrap().unwrap().password_hash.is_empty());
        assert_eq!(row(&s, &id).await["joined"][0]["userId"], json!(guest.id));
        assert_eq!(ask(&s, "/auth/login", "", json!({"username": "Mia", "password": PASSWORD})).await.0, StatusCode::OK);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_new_account_is_made() {
        let s = Server::start().await;
        open(&s);
        let (id, token) = invitation(&s, json!({"expiresInHours": 24})).await;
        // The account can't be written yet.
        let hold = s.state.wdb.engine().hold_changes().await;
        let caller = press(&s.app, "/auth/register", "", json!({"username": "Ben", "password": PASSWORD, "inviteToken": token}));
        until("the invitation is used", async || used(&s, &id)).await;
        caller.abort();
        let _ = caller.await;
        assert!(s.state.wdb.get_user_by_username("Ben").await.unwrap().is_none());
        drop(hold);
        finished(&s.state).await;
        let (status, ben) = ask(&s, "/auth/login", "", json!({"username": "Ben", "password": PASSWORD})).await;
        assert_eq!(status, StatusCode::OK, "{ben}");
        assert_eq!(row(&s, &id).await["joined"][0]["userId"], ben["user"]["id"]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_first_account_owns_the_server() {
        let dir = tempfile::tempdir().unwrap();
        let state = server::open_state(dir.path()).await;
        let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
        // The server can't be given to anybody yet.
        let hold = state.owner_user_id.clone().read_owned().await;
        let caller = press(&app, "/auth/register", "", json!({"username": "Noor", "password": PASSWORD}));
        until("the account is there", async || state.wdb.get_user_by_username("Noor").await.unwrap().is_some()).await;
        caller.abort();
        let _ = caller.await;
        assert!(hold.is_none());
        drop(hold);
        finished(&state).await;
        let noor = state.wdb.get_user_by_username("Noor").await.unwrap().unwrap();
        assert_eq!(*state.owner_user_id.read().await, Some(noor.user_id as i64));
        assert_eq!(state.wdb.list_channels(None).await.unwrap().len(), 2, "with the rooms of a new server");
    }
}
