//! Service role persistence, independent authorization gates and real TCP traffic.
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::future::IntoFuture;
use std::{path::Path, sync::Arc, time::Duration};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

/// These fixtures put guest accounts on the server. With no saved join
/// setting guest access is closed (owner's answer 1), and a server whose guest
/// access is closed signs its guests out (answer 2), so the fixture saves
/// guest access open, as a server that has guests would.
fn admit_guests(path: &Path) {
    std::fs::create_dir_all(path).unwrap();
    std::fs::write(
        path.join("admin_policies.json"),
        r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#,
    )
    .unwrap();
}

async fn server(path: &Path) -> Arc<AppState> {
    configured_server(path, vec![]).await
}

async fn configured_server(path: &Path, admin_user_ids: Vec<i64>) -> Arc<AppState> {
    listening_server(path, admin_user_ids, "127.0.0.1", 0).await
}

async fn listening_server(
    path: &Path,
    admin_user_ids: Vec<i64>,
    host: &str,
    port: u16,
) -> Arc<AppState> {
    admit_guests(path);
    Arc::new(
        AppState::new(ServerConfig {
            host: host.into(),
            port,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "admin-role-contract-only".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids,
            blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        })
        .await
        .unwrap(),
    )
}

fn token(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: false,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn router(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

async fn seed(state: &AppState) -> (u64, u64, u64) {
    let owner = state
        .wdb
        .create_user("owner", None, "registered-test-hash")
        .await
        .unwrap();
    let member = state
        .wdb
        .create_user("member", None, "registered-test-hash")
        .await
        .unwrap();
    let guest = state.wdb.create_user("guest", None, "").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    (owner, member, guest)
}

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    credential: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(token) = credential {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let data = to_bytes(response.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&data)
            .unwrap_or_else(|_| json!({"raw":String::from_utf8_lossy(&data)})),
    )
}
async fn catalog(app: &Router, token: &str) -> Value {
    let (status, data) = request(
        app,
        Method::GET,
        "/admin/service-access",
        Some(token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{data}");
    data
}
async fn save(app: &Router, token: &str, data: &Value) -> (StatusCode, Value) {
    request(
        app,
        Method::PUT,
        "/admin/service-access",
        Some(token),
        json!({"revision":data["access"]["revision"],"roles":data["access"]["roles"]}),
    )
    .await
}
fn register(dir: &Path, address: std::net::SocketAddr, exposed: bool) {
    std::fs::write(dir.join("service_endpoints.json"), json!([
        {"id":"printer","name":"Office printer","kind":"printing","address":address.to_string(),"exposed":exposed},
        {"id":"minecraft","name":"Minecraft","kind":"game","address":address.to_string(),"exposed":true},
        {"id":"future","name":"Future service","kind":"anything","address":address.to_string(),"exposed":true}
    ]).to_string()).unwrap();
}
fn custom(data: &mut Value, uid: u64) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    data["access"]["roles"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":id,"name":"Print team","members":[uid],"services":["printer"]}));
    id
}
#[tokio::test]
async fn roles_are_separate_from_admin_and_device_admission() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member, guest) = seed(&state).await;
    let app = router(&state);
    register(dir.path(), "127.0.0.1:9100".parse().unwrap(), true);
    let admin = token(&state, owner);
    let ordinary = token(&state, member);
    assert_eq!(
        request(
            &app,
            Method::GET,
            "/admin/service-access",
            None,
            Value::Null
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    for uid in [member, guest] {
        assert_eq!(
            request(
                &app,
                Method::GET,
                "/admin/service-access",
                Some(&token(&state, uid)),
                Value::Null
            )
            .await
            .0,
            StatusCode::FORBIDDEN
        );
    }
    assert_eq!(
        request(&app, Method::GET, "/services", Some(&ordinary), Value::Null)
            .await
            .1["services"],
        json!([])
    );
    let mut data = catalog(&app, &admin).await;
    let stale = data.clone();
    let id = custom(&mut data, member);
    assert_eq!(save(&app, &ordinary, &data).await.0, StatusCode::FORBIDDEN);
    let (status, data) = save(&app, &admin, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    assert_eq!(save(&app, &admin, &stale).await.0, StatusCode::CONFLICT);
    let (status, visible) =
        request(&app, Method::GET, "/services", Some(&ordinary), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(visible["services"].as_array().unwrap().len(), 1);
    assert_eq!(visible["services"][0]["id"], "printer");
    assert!(!visible.to_string().contains("127.0.0.1"));
    assert!(!state.is_admin(member as i64).await);
    assert_eq!(
        request(
            &app,
            Method::GET,
            "/admin/stats",
            Some(&ordinary),
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(&app, Method::GET, "/services", Some(&admin), Value::Null)
            .await
            .1["services"],
        json!([]),
        "admin is not a service grant"
    );
    for mutate in [
        "delete-built-in",
        "rename-built-in",
        "builtin-members",
        "unknown-service",
        "guest",
        "duplicate",
    ] {
        let mut bad = data.clone();
        match mutate {
            "delete-built-in" => {
                bad["access"]["roles"].as_array_mut().unwrap().remove(0);
            }
            "rename-built-in" => bad["access"]["roles"][0]["name"] = json!("Other"),
            "builtin-members" => bad["access"]["roles"][0]["members"] = json!([member]),
            "unknown-service" => bad["access"]["roles"][6]["services"] = json!(["not-registered"]),
            "guest" => bad["access"]["roles"][6]["members"] = json!([guest]),
            _ => {
                let row = bad["access"]["roles"][6].clone();
                bad["access"]["roles"].as_array_mut().unwrap().push(row);
            }
        }
        assert_eq!(
            save(&app, &admin, &bad).await.0,
            StatusCode::BAD_REQUEST,
            "{mutate}"
        );
    }
    let mut renamed = data.clone();
    renamed["access"]["roles"][6]["name"] = json!("New team name");
    let (status, mut renamed) = save(&app, &admin, &renamed).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(renamed["access"]["roles"][6]["id"], id);
    renamed["access"]["roles"].as_array_mut().unwrap().pop();
    assert_eq!(save(&app, &admin, &renamed).await.0, StatusCode::OK);
    assert_eq!(
        request(&app, Method::GET, "/services", Some(&ordinary), Value::Null)
            .await
            .1["services"],
        json!([])
    );
}

async fn ws_connect(
    address: std::net::SocketAddr,
    id: &str,
    token: &str,
) -> Result<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    tokio_tungstenite::tungstenite::Error,
> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut req = format!("ws://{address}/services/{id}/connect")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());
    tokio_tungstenite::connect_async(req)
        .await
        .map(|(socket, _)| socket)
}
#[tokio::test]
async fn registry_refuses_the_operator_port() {
    // Owner's answer 44: the operator door is its own loopback listener. A
    // tunnel into it arrives as a loopback peer with no forwarding header, the
    // console caller operator_auth admits, so the registry fails closed.
    let dir = tempfile::tempdir().unwrap();
    let state = listening_server(dir.path(), vec![], "127.0.0.1", 39001).await;
    let operator_port: u16 = 39091;
    state.operator_port.set(operator_port).unwrap();
    let (owner, member, _) = seed(&state).await;
    let app = router(&state);
    let admin = token(&state, owner);
    let ordinary = token(&state, member);
    register(dir.path(), "127.0.0.1:9100".parse().unwrap(), true);
    let mut data = catalog(&app, &admin).await;
    custom(&mut data, member);
    assert_eq!(save(&app, &admin, &data).await.0, StatusCode::OK);
    let (status, body) =
        request(&app, Method::GET, "/services", Some(&ordinary), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "another loopback port stays usable: {body}");
    for target in [
        format!("127.0.0.1:{operator_port}"),
        format!("[::1]:{operator_port}"),
        format!("[::ffff:127.0.0.1]:{operator_port}"),
    ] {
        register(dir.path(), target.parse().unwrap(), true);
        let (status, body) =
            request(&app, Method::GET, "/services", Some(&ordinary), Value::Null).await;
        assert_eq!(
            status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{target} is the operator door: {body}"
        );
    }
}
#[tokio::test]
async fn registry_refuses_the_authoritys_own_listener() {
    // A tunnel into the Authority's own listener would arrive as a loopback
    // peer with no forwarding header, which the operator guard reads as a
    // console caller. Such an entry must make the registry unavailable.
    let dir = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let state = listening_server(dir.path(), vec![], "127.0.0.1", address.port()).await;
    let (owner, member, _) = seed(&state).await;
    let app = router(&state);
    let http = tokio::spawn(axum::serve(listener, app.clone()).into_future());
    let admin = token(&state, owner);
    let ordinary = token(&state, member);
    register(dir.path(), "127.0.0.1:9100".parse().unwrap(), true);
    let mut data = catalog(&app, &admin).await;
    custom(&mut data, member);
    assert_eq!(save(&app, &admin, &data).await.0, StatusCode::OK);
    let (status, _) =
        request(&app, Method::GET, "/services", Some(&ordinary), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    for target in [
        address.to_string(),
        format!("127.0.0.2:{}", address.port()),
        format!("[::1]:{}", address.port()),
        format!("[::ffff:127.0.0.1]:{}", address.port()),
    ] {
        register(dir.path(), target.parse().unwrap(), true);
        let (status, body) =
            request(&app, Method::GET, "/services", Some(&ordinary), Value::Null).await;
        assert_eq!(
            status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{target} is the Authority's own listener: {body}"
        );
        let error = ws_connect(address, "printer", &ordinary).await.unwrap_err();
        assert!(
            matches!(error, tokio_tungstenite::tungstenite::Error::Http(ref r) if r.status() == StatusCode::SERVICE_UNAVAILABLE),
            "{target}: {error:?}"
        );
    }
    http.abort();
    // A wildcard bind listens on every local address, and an exact bind on
    // its own address, so the same port there is the Authority too.
    for (host, target) in [
        ("0.0.0.0", "192.0.2.10:39001"),
        ("::", "192.0.2.10:39001"),
        ("192.0.2.10", "192.0.2.10:39001"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let state = listening_server(dir.path(), vec![], host, 39001).await;
        let (_, member, _) = seed(&state).await;
        let app = router(&state);
        register(dir.path(), target.parse().unwrap(), true);
        let (status, body) = request(
            &app,
            Method::GET,
            "/services",
            Some(&token(&state, member)),
            Value::Null,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{target} under host {host}: {body}"
        );
    }
    // Another port on loopback, or the same port on another host, stays usable.
    let dir = tempfile::tempdir().unwrap();
    let state = listening_server(dir.path(), vec![], "127.0.0.1", 39001).await;
    let (_, member, _) = seed(&state).await;
    let app = router(&state);
    for target in ["127.0.0.1:39002", "192.0.2.10:39001"] {
        register(dir.path(), target.parse().unwrap(), true);
        let (status, body) = request(
            &app,
            Method::GET,
            "/services",
            Some(&token(&state, member)),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{target}: {body}");
    }
}
#[tokio::test]
async fn real_tcp_gateway_denies_ungranted_and_stops_after_revocation() {
    use futures::{SinkExt, StreamExt};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let app = router(&state);
    let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    register(dir.path(), upstream.local_addr().unwrap(), true);
    let admin = token(&state, owner);
    let ordinary = token(&state, member);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let http = tokio::spawn(axum::serve(listener, app.clone()).into_future());
    for (id, token) in [
        ("printer", &ordinary),
        ("printer", &admin),
        ("unknown", &ordinary),
    ] {
        let error = ws_connect(address, id, token).await.unwrap_err();
        assert!(
            matches!(error, tokio_tungstenite::tungstenite::Error::Http(ref r) if r.status() == StatusCode::FORBIDDEN)
        );
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(50), upstream.accept())
            .await
            .is_err(),
        "denials must never connect to target"
    );
    let mut data = catalog(&app, &admin).await;
    custom(&mut data, member);
    let (status, mut data) = save(&app, &admin, &data).await;
    assert_eq!(status, StatusCode::OK);
    assert!(ws_connect(address, "minecraft", &ordinary).await.is_err());
    let mut socket = ws_connect(address, "printer", &ordinary).await.unwrap();
    let (mut tcp, _) = tokio::time::timeout(Duration::from_secs(3), upstream.accept())
        .await
        .unwrap()
        .unwrap();
    socket
        .send(tokio_tungstenite::tungstenite::Message::Binary(
            b"real printer payload".to_vec().into(),
        ))
        .await
        .unwrap();
    let mut bytes = [0; 20];
    tokio::time::timeout(Duration::from_secs(3), tcp.read_exact(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&bytes, b"real printer payload");
    tcp.write_all(b"printed").await.unwrap();
    assert_eq!(
        socket.next().await.unwrap().unwrap().into_data(),
        b"printed".as_slice()
    );
    data["access"]["roles"][6]["services"] = json!([]);
    assert_eq!(save(&app, &admin, &data).await.0, StatusCode::OK);
    let ended = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap();
    assert!(
        ended.is_none()
            || matches!(
                ended,
                Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_)))
            )
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), tcp.read(&mut bytes))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    assert!(ws_connect(address, "printer", &ordinary).await.is_err());
    // Explicit exposure remains an independent gate, even with the role grant.
    let mut data = catalog(&app, &admin).await;
    data["access"]["roles"][6]["services"] = json!(["printer"]);
    assert_eq!(save(&app, &admin, &data).await.0, StatusCode::OK);
    register(dir.path(), upstream.local_addr().unwrap(), false);
    assert!(ws_connect(address, "printer", &ordinary).await.is_err());
    http.abort();
}

#[tokio::test]
async fn corrupt_storage_and_registry_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let app = router(&state);
    register(dir.path(), "127.0.0.1:9100".parse().unwrap(), true);
    let admin = token(&state, owner);
    let mut data = catalog(&app, &admin).await;
    custom(&mut data, member);
    assert_eq!(save(&app, &admin, &data).await.0, StatusCode::OK);
    let p = state.wdb.engine().projection_state();
    p.insert(
        "service_access",
        b"v1".to_vec(),
        b"corruption".to_vec(),
        p.applied_commit_seq(),
    );
    assert_eq!(
        request(
            &app,
            Method::GET,
            "/services",
            Some(&token(&state, member)),
            Value::Null
        )
        .await
        .0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        save(&app, &admin, &data).await.0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    std::fs::write(dir.path().join("service_endpoints.json"), "broken").unwrap();
    assert_eq!(
        request(
            &app,
            Method::GET,
            "/admin/service-access",
            Some(&admin),
            Value::Null
        )
        .await
        .0,
        StatusCode::SERVICE_UNAVAILABLE
    );
}

#[tokio::test]
#[ignore]
async fn write_service_fixture_child() {
    let path = std::env::var("WABI_SERVICE_REPLAY_DIR").unwrap();
    let state = server(Path::new(&path)).await;
    let (owner, member, _) = seed(&state).await;
    let app = router(&state);
    register(Path::new(&path), "127.0.0.1:9100".parse().unwrap(), true);
    let admin = token(&state, owner);
    let mut data = catalog(&app, &admin).await;
    custom(&mut data, member);
    assert_eq!(save(&app, &admin, &data).await.0, StatusCode::OK);
}
#[tokio::test]
async fn grants_replay_after_process_restart() {
    let dir = tempfile::tempdir().unwrap();
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "write_service_fixture_child", "--ignored"])
        .env("WABI_SERVICE_REPLAY_DIR", dir.path())
        .output()
        .unwrap();
    assert!(
        child.status.success(),
        "{}",
        String::from_utf8_lossy(&child.stderr)
    );
    let state = server(dir.path()).await;
    let app = router(&state);
    let uid = state
        .wdb
        .list_users()
        .await
        .unwrap()
        .into_iter()
        .find(|u| u.username == "member")
        .unwrap()
        .user_id;
    let (status, data) = request(
        &app,
        Method::GET,
        "/services",
        Some(&token(&state, uid)),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(data["services"][0]["id"], "printer");
    assert!(!state.is_admin(uid as i64).await);
}

#[tokio::test]
async fn builtin_grants_follow_current_role_and_concurrent_saves_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let app = router(&state);
    register(dir.path(), "127.0.0.1:9100".parse().unwrap(), true);
    let admin = token(&state, owner);
    let ordinary = token(&state, member);
    let mut data = catalog(&app, &admin).await;
    data["access"]["roles"][5]["services"] = json!(["future"]);
    let (a, b) = tokio::join!(save(&app, &admin, &data), save(&app, &admin, &data));
    assert!(
        (a.0 == StatusCode::OK && b.0 == StatusCode::CONFLICT)
            || (b.0 == StatusCode::OK && a.0 == StatusCode::CONFLICT)
    );
    let before = request(&app, Method::GET, "/services", Some(&ordinary), Value::Null)
        .await
        .1;
    assert_eq!(before["services"][0]["id"], "future");
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId":member,"workspaceId":"default-workspace","role":"Moderator","assignedBy":owner})).await.unwrap();
    assert_eq!(
        request(&app, Method::GET, "/services", Some(&ordinary), Value::Null)
            .await
            .1["services"],
        json!([]),
        "higher authority role does not inherit Member service grants"
    );
    assert_eq!(
        save(&app, &ordinary, &catalog(&app, &admin).await).await.0,
        StatusCode::FORBIDDEN
    );
    state.revoke_user(member as i64).await.unwrap();
    assert_eq!(
        request(&app, Method::GET, "/services", Some(&ordinary), Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn open_gateway_rechecks_account_revocation_and_exposure() {
    use futures::StreamExt;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let app = router(&state);
    let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    register(dir.path(), upstream.local_addr().unwrap(), true);
    let admin = token(&state, owner);
    let ordinary = token(&state, member);
    let mut data = catalog(&app, &admin).await;
    custom(&mut data, member);
    assert_eq!(save(&app, &admin, &data).await.0, StatusCode::OK);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let http = tokio::spawn(axum::serve(listener, app).into_future());
    let mut socket = ws_connect(address, "printer", &ordinary).await.unwrap();
    let (tcp, _) = upstream.accept().await.unwrap();
    register(dir.path(), upstream.local_addr().unwrap(), false);
    let ended = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap();
    assert!(
        ended.is_none()
            || matches!(
                ended,
                Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_)))
            )
    );
    drop(tcp);
    register(dir.path(), upstream.local_addr().unwrap(), true);
    let mut socket = ws_connect(address, "printer", &ordinary).await.unwrap();
    let (_tcp, _) = upstream.accept().await.unwrap();
    state.revoke_user(member as i64).await.unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap();
    assert!(
        ended.is_none()
            || matches!(
                ended,
                Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_)))
            )
    );
    assert!(ws_connect(address, "printer", &ordinary).await.is_err());
    http.abort();
}

#[tokio::test]
async fn service_roles_of_the_owner_and_peer_admins_need_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let app = router(&state);
    register(dir.path(), "127.0.0.1:9100".parse().unwrap(), true);
    let mut admins = vec![];
    for name in ["admin-a", "admin-b"] {
        let uid = state
            .wdb
            .create_user(name, None, "registered-test-hash")
            .await
            .unwrap();
        state.wdb.ingest_event("rbac", "assign_role", &json!({"userId":uid,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner})).await.unwrap();
        assert!(state.is_admin(uid as i64).await);
        admins.push(uid);
    }
    let (a, b) = (admins[0], admins[1]);
    let owner_token = token(&state, owner);
    let a_token = token(&state, a);
    let reaches = |data: &Value, id: &str| {
        data["services"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == id)
    };
    // The owner grants itself the printer and puts both admins in a role.
    let mut data = catalog(&app, &owner_token).await;
    data["access"]["roles"][0]["services"] = json!(["printer"]);
    let role = custom(&mut data, b);
    data["access"]["roles"][6]["members"] = json!([b, a]);
    let (status, data) = save(&app, &owner_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    assert_eq!(data["access"]["roles"][6]["id"], role);

    // A refused save writes nothing: same revision, same reach.
    let refused = |data: Value, why: &'static str| {
        let app = app.clone();
        let a_token = a_token.clone();
        async move {
            let (status, body) = save(&app, &a_token, &data).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{why}: {body}");
            let after = catalog(&app, &a_token).await;
            assert_eq!(
                after["access"]["revision"], data["access"]["revision"],
                "{why}: a refused save must not write"
            );
        }
    };
    let mut cut = data.clone();
    cut["access"]["roles"][0]["services"] = json!([]);
    refused(cut, "a non-owner admin cuts the owner off a service").await;
    let (_, visible) = request(
        &app,
        Method::GET,
        "/services",
        Some(&owner_token),
        Value::Null,
    )
    .await;
    assert!(reaches(&visible, "printer"), "{visible}");
    let mut peer = data.clone();
    peer["access"]["roles"][1]["services"] = json!(["minecraft"]);
    refused(peer, "a non-owner admin changes what admins reach").await;
    let mut removed = data.clone();
    removed["access"]["roles"][6]["members"] = json!([a]);
    refused(removed, "a non-owner admin removes a peer admin").await;
    let mut dropped = data.clone();
    dropped["access"]["roles"].as_array_mut().unwrap().pop();
    refused(
        dropped,
        "a non-owner admin deletes a role a peer admin holds",
    )
    .await;
    let mut created = data.clone();
    created["access"]["roles"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":uuid::Uuid::new_v4().to_string(),"name":"Peers","members":[b],"services":["minecraft"]}));
    refused(
        created,
        "a non-owner admin creates a role holding a peer admin",
    )
    .await;
    let mut emptied = data.clone();
    emptied["access"]["roles"][6]["services"] = json!([]);
    refused(
        emptied,
        "a non-owner admin empties the services of a role a peer admin holds",
    )
    .await;
    let mut swapped = data.clone();
    swapped["access"]["roles"][6]["services"] = json!(["minecraft"]);
    refused(
        swapped,
        "a non-owner admin changes what a peer admin's role reaches",
    )
    .await;
    let (_, visible) = request(
        &app,
        Method::GET,
        "/services",
        Some(&token(&state, b)),
        Value::Null,
    )
    .await;
    assert!(reaches(&visible, "printer"), "{visible}");

    // The owner may remove the peer admin.
    let mut data = data;
    data["access"]["roles"][6]["members"] = json!([a]);
    let (status, data) = save(&app, &owner_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    let mut added = data.clone();
    added["access"]["roles"][6]["members"] = json!([a, b]);
    refused(added, "a non-owner admin adds a peer admin").await;

    // A lower rank, itself, and lower built-in roles stay in the admin's reach.
    let mut data = data;
    data["access"]["roles"][6]["members"] = json!([a, member]);
    let (status, data) = save(&app, &a_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    let mut widened = data.clone();
    widened["access"]["roles"][6]["services"] = json!(["printer", "minecraft"]);
    refused(
        widened,
        "a non-owner admin adds a service admins lack to a role it holds",
    )
    .await;
    let mut data = data;
    data["access"]["roles"][6]["members"] = json!([member]);
    let (status, mut data) = save(&app, &a_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    data["access"]["roles"][6]["services"] = json!(["printer", "minecraft"]);
    let (status, mut data) = save(&app, &a_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    data["access"]["roles"][6]["services"] = json!(["printer"]);
    let (status, mut data) = save(&app, &a_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    data["access"]["roles"][5]["services"] = json!(["minecraft"]);
    let (status, data) = save(&app, &a_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    let (_, visible) = request(
        &app,
        Method::GET,
        "/services",
        Some(&token(&state, member)),
        Value::Null,
    )
    .await;
    assert!(
        reaches(&visible, "printer") && reaches(&visible, "minecraft"),
        "{visible}"
    );
    // The owner changes its own and the admins' built-in roles.
    let mut data = data;
    data["access"]["roles"][0]["services"] = json!([]);
    data["access"]["roles"][1]["services"] = json!(["minecraft"]);
    let (status, _) = save(&app, &owner_token, &data).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_non_owner_admin_cannot_widen_its_own_or_a_peers_service_role() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, _member, _) = seed(&state).await;
    let app = router(&state);
    register(dir.path(), "127.0.0.1:9100".parse().unwrap(), true);
    let mut ids = vec![];
    for name in ["admin-a", "admin-b"] {
        let uid = state
            .wdb
            .create_user(name, None, "registered-test-hash")
            .await
            .unwrap();
        state.wdb.ingest_event("rbac", "assign_role", &json!({"userId":uid,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner})).await.unwrap();
        ids.push(uid);
    }
    let (a, b) = (ids[0], ids[1]);
    let (owner_token, a_token) = (token(&state, owner), token(&state, a));
    let reaches = |token: String, id: &'static str| {
        let app = app.clone();
        async move {
            let (_, visible) = request(&app, Method::GET, "/services", Some(&token), Value::Null).await;
            visible["services"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["id"] == id)
        }
    };
    // The owner withholds the printer from admins, gives peer admin B a
    // Minecraft role and gives A alone a Minecraft role.
    let mut data = catalog(&app, &owner_token).await;
    data["access"]["roles"][1]["services"] = json!([]);
    custom(&mut data, b);
    data["access"]["roles"][6]["services"] = json!(["minecraft"]);
    data["access"]["roles"].as_array_mut().unwrap().push(
        json!({"id":uuid::Uuid::new_v4().to_string(),"name":"Solo","members":[a],"services":["minecraft"]}),
    );
    let (status, data) = save(&app, &owner_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    let refused = |data: Value, why: &'static str| {
        let app = app.clone();
        let a_token = a_token.clone();
        async move {
            let (status, body) = save(&app, &a_token, &data).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{why}: {body}");
            let after = catalog(&app, &a_token).await;
            assert_eq!(
                after["access"]["revision"], data["access"]["revision"],
                "{why}: a refused save must not write"
            );
        }
    };
    // Case 1: A creates a role holding only itself with the withheld service.
    let mut mine = data.clone();
    mine["access"]["roles"].as_array_mut().unwrap().push(
        json!({"id":uuid::Uuid::new_v4().to_string(),"name":"Mine","members":[a],"services":["printer"]}),
    );
    refused(mine, "a non-owner admin grants itself a service withheld from admins").await;
    // Nor joins a role that reaches it.
    let mut joined = data.clone();
    joined["access"]["roles"][6]["members"] = json!([b, a]);
    refused(joined, "a non-owner admin joins a peer's role").await;
    // Nor adds it to a role it already holds.
    let mut widened = data.clone();
    widened["access"]["roles"][7]["services"] = json!(["minecraft", "printer"]);
    refused(widened, "a non-owner admin widens a role it holds").await;
    assert!(!reaches(a_token.clone(), "printer").await);
    // Case 2: A changes the services of a role peer admin B holds.
    let mut peer = data.clone();
    peer["access"]["roles"][6]["services"] = json!(["printer"]);
    refused(peer, "a non-owner admin changes what a peer admin reaches").await;
    assert!(reaches(token(&state, b), "minecraft").await);
    assert!(!reaches(token(&state, b), "printer").await);
    // A may still narrow its own role and leave it.
    let mut data = data;
    data["access"]["roles"][7]["services"] = json!([]);
    let (status, mut data) = save(&app, &a_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    data["access"]["roles"][7]["members"] = json!([]);
    let (status, data) = save(&app, &a_token, &data).await;
    assert_eq!(status, StatusCode::OK, "{data}");
    assert!(!reaches(a_token.clone(), "minecraft").await);
}

/// The longest wait of a few people who change something about who is in a room, a ban for
/// example, over this time.
async fn longest_wait_for_the_gate(state: &AppState, seconds: u64) -> Duration {
    let started = std::time::Instant::now();
    let mut longest = Duration::ZERO;
    while started.elapsed() < Duration::from_secs(seconds) {
        let asked = std::time::Instant::now();
        drop(state.membership_gate.write().await);
        longest = longest.max(asked.elapsed());
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    longest
}

/// A member who opens a service and does not read what it sends holds nobody else up, and is
/// cut off when they lose the service, although they still do not read. Nor does a service
/// that does not read, or one that never answers.
#[tokio::test(flavor = "multi_thread")]
async fn one_who_does_not_read_a_service_holds_nobody_up() {
    use futures::SinkExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let app = router(&state);
    let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    register(dir.path(), upstream.local_addr().unwrap(), true);
    let (admin, ordinary) = (token(&state, owner), token(&state, member));
    let mut data = catalog(&app, &admin).await;
    custom(&mut data, member);
    let (status, mut data) = save(&app, &admin, &data).await;
    assert_eq!(status, StatusCode::OK);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let http = tokio::spawn(axum::serve(listener, app.clone()).into_future());

    // The member does not read.
    let _silent = ws_connect(address, "printer", &ordinary).await.unwrap();
    let (tcp, _) = upstream.accept().await.unwrap();
    let (mut from, mut to) = tcp.into_split();
    let flood = tokio::spawn(async move { while to.write_all(&[7; 65536]).await.is_ok() {} });
    tokio::time::sleep(Duration::from_millis(500)).await;
    let waited = longest_wait_for_the_gate(&state, 3).await;
    assert!(waited < Duration::from_millis(1000), "everybody waited {waited:?} for a member who does not read");

    // The service does not read.
    let mut talks = ws_connect(address, "printer", &ordinary).await.unwrap();
    let (_deaf, _) = upstream.accept().await.unwrap();
    let talking = tokio::spawn(async move {
        while talks.send(tokio_tungstenite::tungstenite::Message::Binary(vec![7; 60000].into())).await.is_ok() {}
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    let waited = longest_wait_for_the_gate(&state, 3).await;
    assert!(waited < Duration::from_millis(1000), "everybody waited {waited:?} for a service that does not read");

    // Without the service the silent one is cut off, before the five seconds are over.
    let _again = ws_connect(address, "printer", &ordinary).await.unwrap();
    let (tcp, _) = upstream.accept().await.unwrap();
    let (mut again_from, mut again_to) = tcp.into_split();
    let again = tokio::spawn(async move { while again_to.write_all(&[7; 65536]).await.is_ok() {} });
    tokio::time::sleep(Duration::from_millis(500)).await;
    data["access"]["roles"][6]["services"] = json!([]);
    assert_eq!(save(&app, &admin, &data).await.0, StatusCode::OK);
    let mut rest = vec![];
    // A connection that ends while bytes are still on their way ends with an error.
    let _ = tokio::time::timeout(Duration::from_millis(2500), again_from.read_to_end(&mut rest)).await.expect("the service was still connected 2.5 seconds after it was taken away");
    let _ = tokio::time::timeout(Duration::from_secs(8), from.read_to_end(&mut rest)).await.expect("the first one stays open for ever");
    for task in [flood, talking, again] { task.abort(); }
    http.abort();
}
