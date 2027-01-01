//! Signed file links and the owner's settings for them. All accounts, rooms
//! and files are made up.
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{header, HeaderMap, Method, Request, StatusCode},
};
use private_chat_server::Server;
use serde_json::{json, Value};
use std::net::SocketAddr;
use tower::ServiceExt;
use wabi_server::{
    app_router::build_app_router,
    auth_extractor::JwtClaims,
    upload_links::{FieldState, Link, UploadLinkPolicy},
};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const SIGNED: &str = "?lk=1&le=1&lu=2&lsi=x&li=3&ls=0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c";

async fn room(server: &Server) -> String {
    let id = server.state.wdb.create_channel("room", ChannelKind::Text, server.owner, false).await.unwrap();
    for user in [server.anna, server.ben] {
        server.state.wdb.add_channel_member(&id, user, wabidb::domain::MemberRole::Member).await.unwrap();
    }
    id
}

/// The secret part of a link never gets into anything that is stored or sent
/// on, whatever an app hands in.
#[tokio::test(flavor = "multi_thread")]
async fn a_signed_address_is_never_stored_or_sent_on() {
    let server = Server::start().await;
    let room = room(&server).await;
    let mut anna = server.socket(server.anna).await;
    let mut ben = server.socket(server.ben).await;
    ben.emit("join-channel", json!(room)).await;
    ben.first(&["channel-messages"]).await;
    ben.drain().await;
    let mut sent = 0;
    for (address, stored) in [
        (format!("/uploads/a.png{SIGNED}"), "/uploads/a.png"),
        ("/uploads/a.png?lk=0".into(), "/uploads/a.png"),
        ("/uploads/a.png?v=2".into(), "/uploads/a.png?v=2"),
    ] {
        for files in [
            json!({"fileUrl": address, "fileName": "a.png", "fileSize": 3}),
            json!({"files": [{"fileUrl": address, "fileName": "a.png", "fileSize": 3}]}),
        ] {
            let mut message = files.clone();
            message["channelId"] = json!(room);
            message["type"] = json!("file");
            // The same file under the same name twice would be one message that comes again.
            sent += 1;
            let client = format!("client-{sent}");
            message["clientMessageId"] = json!(client);
            let (event, answer) = anna.ask("message", message, &["message-accepted", "message-error"]).await;
            assert_eq!(event, "message-accepted", "{answer}");
            assert_eq!(answer["clientMessageId"], client.as_str());
            let id = answer["messageId"].as_str().unwrap();
            let saved = server.state.wdb.get_message_typed(id).await.unwrap().unwrap();
            assert_eq!(saved.files[0].file_url, stored);
            let (_, heard) = ben.first(&["message"]).await;
            assert_eq!(heard["message"]["clientMessageId"], client.as_str());
            let shown = heard["message"]["fileUrl"].as_str().or(heard["message"]["files"][0]["fileUrl"].as_str());
            assert_eq!(shown, Some(stored), "{heard}");
        }
    }
    let signed = format!("/uploads/p.png{SIGNED}");

    let album = server.state.wdb.create_album("channel", &room, "album", server.anna).await.unwrap();
    let (status, made) = server.call("POST", &format!("/albums/{album}/items"), server.anna,
        json!({"attachment_url": signed, "attachment_name": "p.png", "attachment_size": 1})).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert_eq!(made["item"]["attachment_url"], "/uploads/p.png");

    let (_, answer) = anna.ask("update-profile", json!({"profilePicture": signed, "bannerUrl": signed, "overlayUrl": signed}),
        &["profile-updated", "profile-update-failed"]).await;
    assert_eq!(server.state.wdb.get_user(server.anna).await.unwrap().unwrap().profile_picture.as_deref(), Some("/uploads/p.png"), "{answer}");
    let layout = server.state.wdb.get_user_layout(server.anna).await.unwrap().unwrap().layout_json;
    assert!(layout.contains("/uploads/p.png") && !layout.contains("lk="), "{layout}");

    let pictures = json!({"displayName": "Test", "iconUrl": signed, "bannerUrl": signed, "deskBackgroundUrl": signed,
        "deskStillUrl": "/uploads/s.png?lk=0", "launchPageFallbackEnabled": true});
    let (status, saved) = server.call("POST", "/admin/policies/frontend_app_metadata", server.owner, pictures).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let kept: Value = serde_json::from_slice(&std::fs::read(server.file("admin_policies.json")).unwrap()).unwrap();
    let kept = &kept["frontend_app_metadata"];
    assert_eq!([&kept["iconUrl"], &kept["bannerUrl"], &kept["deskBackgroundUrl"], &kept["deskStillUrl"]],
        [&json!("/uploads/p.png"), &json!("/uploads/p.png"), &json!("/uploads/p.png"), &json!("/uploads/s.png")]);
}

/// "Copy picture address" in a browser gives a signed address; people paste it.
#[tokio::test(flavor = "multi_thread")]
async fn a_signed_address_pasted_into_a_text_is_stored_without_its_key() {
    let server = Server::start().await;
    let room = room(&server).await;
    let text = format!("look (https://chat.example/uploads/a.png{SIGNED}) and /uploads/b.png{SIGNED}&v=2");
    let plain = "look (https://chat.example/uploads/a.png) and /uploads/b.png";
    let mut anna = server.socket(server.anna).await;
    let mut ben = server.socket(server.ben).await;
    ben.emit("join-channel", json!(room)).await;
    ben.first(&["channel-messages"]).await;
    ben.drain().await;

    let (event, answer) = anna.ask("message", json!({"channelId": room, "text": text, "clientMessageId": "c"}), &["message-accepted", "message-error"]).await;
    assert_eq!(event, "message-accepted", "{answer}");
    let id = answer["messageId"].as_str().unwrap();
    assert_eq!(server.state.wdb.get_message_typed(id).await.unwrap().unwrap().content, plain);
    assert_eq!(ben.first(&["message"]).await.1["message"]["text"], plain);
    anna.emit("edit-message", json!({"channelId": room, "messageId": id, "newText": format!("again {text}")})).await;
    assert_eq!(ben.first(&["message-edited"]).await.1["newText"], format!("again {plain}"));
    assert_eq!(server.state.wdb.get_message_typed(id).await.unwrap().unwrap().content, format!("again {plain}"));

    let id = server.say(&room, server.anna, &text).await;
    assert_eq!(server.state.wdb.get_message_typed(&id).await.unwrap().unwrap().content, plain);

    let wdb = &server.state.wdb;
    let album = wdb.create_album("channel", &room, &text, server.anna).await.unwrap();
    wdb.add_item(&album, "/uploads/a.png", &text, Some(&text), None, None, server.anna).await.unwrap();
    wdb.create_incident(&room, &text, &text, "low", server.anna).await.unwrap();
    wdb.create_wiki_page(&room, &text, "body", server.anna, "", "other", 0).await.unwrap();
    wdb.update_channel(&room, &json!({"description": text}), server.owner).await.unwrap();
    let page = server.state.wdb.create_wiki_page(&room, "page", &text, server.anna, "", "", 0).await.unwrap();
    server.state.wdb.update_wiki_page(&room, &page, "page", &format!("new {text}"), server.anna, "", "", 0).await.unwrap();
    let thread = server.state.wdb.create_forum_thread(&room, &text, server.anna, Some(&text), None, None).await.unwrap();
    server.state.wdb.create_forum_post(&room, &thread, &text, server.anna, None).await.unwrap();
    let dm = server.dm(server.anna, server.ben).await;
    let note = json!({"title": "note", "text": text}).to_string();
    let (status, saved) = server.call("POST", &format!("/conversation-notes/{dm}"), server.anna, json!({"content": note})).await;
    assert_eq!(status, StatusCode::OK, "{saved}");

    // Whatever was stored: the signature is nowhere in the data folder.
    fn files(dir: &std::path::Path, found: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            if entry.path().is_dir() { files(&entry.path(), found) } else { found.push(entry.path()) }
        }
    }
    let mut all = Vec::new();
    files(&server.file("."), &mut all);
    let mut texts = 0;
    for path in all {
        let bytes = std::fs::read(&path).unwrap_or_default();
        let has = |needle: &str| bytes.windows(needle.len()).any(|part| part == needle.as_bytes());
        texts += usize::from(has("https://chat.example/uploads/a.png"));
        assert!(!has("lsi=x"), "{}", path.display());
    }
    assert!(texts > 0, "the search reads what is stored");
}

const BYTES: &[u8] = b"abcdefghijklmnopqrstuvwxyz";
const SETTINGS: &str = "/api/admin/policies/upload_links";

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// One request to the whole server, as an app or a stranger sends it.
async fn ask(server: &Server, method: Method, uri: &str, headers: &[(&str, &str)], body: Value) -> (StatusCode, HeaderMap, Vec<u8>) {
    // Requests are counted per address, so each comes from its own.
    static NEXT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(1);
    let [a, b] = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed).to_be_bytes();
    let mut request = Request::builder().method(method).uri(uri)
        .extension(ConnectInfo(SocketAddr::from(([10, 8, a, b], 3001))));
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let body = if body.is_null() { Body::empty() } else {
        request = request.header("content-type", "application/json");
        Body::from(body.to_string())
    };
    let response = build_app_router(server.state.clone()).oneshot(request.body(body).unwrap()).await.unwrap();
    let (parts, body) = response.into_parts();
    (parts.status, parts.headers, to_bytes(body, 1 << 20).await.unwrap().to_vec())
}

async fn api(server: &Server, path: &str, credential: Option<&str>, body: Value) -> (StatusCode, Value) {
    let headers: Vec<_> = credential.iter().map(|credential| ("authorization", *credential)).collect();
    let (status, _, bytes) = ask(server, Method::POST, path, &headers, body).await;
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
}

/// The answer to a request that carries nothing but the address.
async fn opens(server: &Server, address: &str) -> StatusCode {
    ask(server, Method::GET, address, &[], Value::Null).await.0
}

fn stepup(server: &Server, age: i64) -> String {
    let claims = JwtClaims {
        sub: server.owner.to_string(), username: "owner".into(), is_guest: false,
        exp: now() + 600 - age, iat: now() - age, jti: uuid::Uuid::new_v4().to_string(), stepup: true, token_type: "access".into(),
    };
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims,
        &jsonwebtoken::EncodingKey::from_secret(server.state.config.jwt_secret.as_bytes())).unwrap()
}

/// Save settings as `user`, with a password check made `age` seconds ago.
async fn save(server: &Server, user: u64, age: Option<i64>, body: Value) -> (StatusCode, Value) {
    let (bearer, proof) = (format!("Bearer {}", server.token(user)), age.map(|age| stepup(server, age)));
    let mut headers = vec![("authorization", bearer.as_str())];
    if let Some(proof) = &proof {
        headers.push(("x-stepup-token", proof));
    }
    let (status, _, bytes) = ask(server, Method::POST, SETTINGS, &headers, body).await;
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn settings(server: &Server, user: u64) -> Value {
    let bearer = format!("Bearer {}", server.token(user));
    let (status, _, bytes) = ask(server, Method::GET, SETTINGS, &[("authorization", &bearer)], Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    serde_json::from_slice(&bytes).unwrap()
}

/// A server with a file in its folder and plain links switched off.
async fn strict() -> Server {
    let server = Server::start().await;
    put_file(&server, "a.png");
    assert_eq!(save(&server, server.owner, None, json!({"plainLinksWork": false})).await.0, StatusCode::OK);
    server
}

fn put_file(server: &Server, name: &str) {
    std::fs::create_dir_all(server.file("uploads")).unwrap();
    std::fs::write(server.file("uploads").join(name), BYTES).unwrap();
}

struct SignIn {
    id: i64,
    bearer: String,
    refresh: String,
}

impl SignIn {
    fn of(answer: &Value, id: i64) -> Self {
        let text = |key: &str| answer[key].as_str().unwrap_or_else(|| panic!("{answer}")).to_owned();
        Self { id, bearer: format!("Bearer {}", text("accessToken")), refresh: text("refreshToken") }
    }

    fn jti(&self) -> String {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        let claims = self.bearer.split('.').nth(1).unwrap();
        let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).unwrap()).unwrap();
        claims["jti"].as_str().unwrap().to_owned()
    }

    async fn link(&self, server: &Server) -> String {
        let (status, answer) = api(server, "/api/upload/links", Some(&self.bearer), json!({"names": ["a.png"]})).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        answer["links"]["a.png"]["url"].as_str().unwrap_or_else(|| panic!("{answer}")).to_owned()
    }
}

const PASSWORD: &str = "made-up-password-1";

async fn member(server: &Server, name: &str) -> i64 {
    let hash = bcrypt::hash(PASSWORD, 4).unwrap();
    server.state.wdb.create_user(name, None, &hash).await.unwrap() as i64
}

async fn sign_in(server: &Server, name: &str, id: i64) -> SignIn {
    let (status, answer) = api(server, "/api/auth/login", None, json!({"username": name, "password": PASSWORD})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    SignIn::of(&answer, id)
}

async fn guest(server: &Server) -> SignIn {
    let (status, answer) = api(server, "/api/auth/guest", None, json!({"username": "Visitor"})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let id = answer["user"]["id"].as_i64().or(answer["userId"].as_i64()).unwrap_or(0);
    SignIn::of(&answer, id)
}

// ── The two settings ────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn nothing_saved_means_plain_links_work_and_links_last_twelve_hours() {
    let server = Server::start().await;
    let shown = settings(&server, server.admin).await;
    assert_eq!((&shown["config"]["plainLinksWork"], &shown["config"]["linkHours"], &shown["fileState"]), (&json!(true), &json!(12), &json!("ok")));
    assert_eq!(shown["linkHoursBounds"], json!({"min": 1, "max": 168, "default": 12}));
    let policy = server.state.upload_links.policy();
    assert_eq!((policy.plain_links_work, policy.link_seconds), (true, 43_200));
    assert!(!server.file("upload_links.json").exists(), "reading writes nothing");
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_owner_changes_them_and_opening_further_needs_the_password() {
    let server = Server::start().await;
    let holds = || { let policy = server.state.upload_links.policy(); (policy.plain_links_work, policy.link_seconds / 3600) };
    for user in [server.admin, server.anna, server.guest] {
        for body in [json!({"plainLinksWork": false}), json!({"linkHours": 1}), json!("nonsense")] {
            let (status, answer) = save(&server, user, Some(0), body).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
        }
    }
    let (status, _, _) = ask(&server, Method::GET, SETTINGS, &[("authorization", &format!("Bearer {}", server.token(server.anna)))], Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(holds(), (true, 12));

    // Stricter needs no password, looser needs one of the last two minutes.
    let owner = server.owner;
    assert_eq!(save(&server, owner, None, json!({"plainLinksWork": false})).await.0, StatusCode::OK);
    assert_eq!(holds(), (false, 12));
    assert_eq!(save(&server, owner, None, json!({"linkHours": 1})).await.0, StatusCode::OK);
    assert_eq!(holds(), (false, 1), "one field leaves the other");
    for (age, body) in [(None, json!({"plainLinksWork": true})), (Some(300), json!({"plainLinksWork": true})),
        (None, json!({"linkHours": 2})), (Some(300), json!({"linkHours": 12})), (None, json!({"plainLinksWork": false, "linkHours": 12}))] {
        assert_eq!(save(&server, owner, age, body.clone()).await.0, StatusCode::UNAUTHORIZED, "{body}");
    }
    assert_eq!(holds(), (false, 1));
    assert_eq!(save(&server, owner, Some(0), json!({"linkHours": 12})).await.0, StatusCode::OK);
    let (status, saved) = save(&server, owner, Some(0), json!({"plainLinksWork": true})).await;
    assert_eq!((status, holds()), (StatusCode::OK, (true, 12)));
    assert_eq!(saved["config"]["changedBy"], json!(owner));

    for body in [json!({"linkHours": 0}), json!({"linkHours": 169}), json!({"linkHours": 2.5}), json!({"linkHours": "12"}),
        json!({}), json!({"plainLinksWork": "no"}), json!({"plainLinksWork": false, "more": 1})] {
        assert_eq!(save(&server, owner, Some(0), body.clone()).await.0, StatusCode::BAD_REQUEST, "{body}");
    }
    assert_eq!(holds(), (true, 12));
    // It outlives a restart.
    save(&server, owner, None, json!({"plainLinksWork": false, "linkHours": 3})).await;
    let again = server.after_a_crash().await;
    assert_eq!(again.state.upload_links.policy(), UploadLinkPolicy {
        plain_links_work: false, link_seconds: 3 * 3600, plain_state: FieldState::Ok, hours_state: FieldState::Ok });
}

/// The settings file as an operator's slip or a bad disk leaves it, and the
/// server started on it.
async fn started_on(settings: &str) -> Server {
    let server = Server::start().await;
    std::fs::write(server.file("upload_links.json"), settings).unwrap();
    let server = server.after_a_crash().await;
    put_file(&server, "a.png");
    server
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_file_is_the_strict_side_and_the_owner_can_repair_it() {
    use FieldState::{Malformed, Ok, Unreadable};
    for (content, plain, hours, plain_state, hours_state) in [
        ("{not json", false, 1, Unreadable, Unreadable),
        ("[]", false, 1, Unreadable, Unreadable),
        (r#"{"linkHours":"x"}"#, true, 1, Ok, Malformed),
        (r#"{"plainLinksWork":"yes"}"#, false, 12, Malformed, Ok),
    ] {
        let server = started_on(content).await;
        let policy = server.state.upload_links.policy();
        assert_eq!(policy, UploadLinkPolicy { plain_links_work: plain, link_seconds: hours * 3600, plain_state, hours_state }, "{content}");
        assert_eq!(settings(&server, server.admin).await["fileState"], policy.worst_state().word());
        assert_eq!(opens(&server, "/uploads/a.png").await, if plain { StatusCode::OK } else { StatusCode::UNAUTHORIZED }, "{content}");
        // Judged against what holds, so the repair that opens further still
        // needs the password.
        assert_eq!(save(&server, server.owner, None, json!({"plainLinksWork": true, "linkHours": 12})).await.0, StatusCode::UNAUTHORIZED);
        let (status, repaired) = save(&server, server.owner, Some(0), json!({"plainLinksWork": true, "linkHours": 12})).await;
        assert_eq!((status, &repaired["fileState"]), (StatusCode::OK, &json!("ok")), "{content}");
        assert_eq!(opens(&server, "/uploads/a.png").await, StatusCode::OK);
        let kept = std::fs::read_dir(server.dir.path()).unwrap().filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("upload_links.json.damaged-")).count();
        assert_eq!(kept, usize::from(plain_state == Unreadable), "{content}: the damaged copy is kept");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_save_tells_every_app_without_a_value() {
    let server = Server::start().await;
    let mut anna = server.socket(server.anna).await;
    // The socket belongs to the router that was made with it.
    let (status, answer) = server.call("POST", "/admin/policies/upload_links", server.owner, json!({"linkHours": 2})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(anna.first(&["upload-links-updated"]).await.1, json!({}));
}

// ── Asking for links ────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn a_signed_in_person_gets_links_and_nobody_else_does() {
    let server = Server::start().await;
    let id = member(&server, "carla").await;
    let carla = sign_in(&server, "carla", id).await;
    let names = json!({"names": ["a.png", "b.png"]});
    assert_eq!(api(&server, "/api/upload/links", None, names.clone()).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(api(&server, "/api/upload/links", Some(&server.bot_key), names.clone()).await.0, StatusCode::FORBIDDEN);

    let life = |answer: &Value| answer["links"]["a.png"]["expiresAt"].as_i64().unwrap() - now();
    let (status, answer) = api(&server, "/api/upload/links", Some(&carla.bearer), names.clone()).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["links"].as_object().unwrap().len(), 2);
    assert!((6 * 3600 - 5..=12 * 3600).contains(&life(&answer)), "{answer}");
    assert_eq!((&answer["renewBeforeSeconds"], &answer["linkSeconds"], &answer["plainLinksWork"]), (&json!(10_800), &json!(43_200), &json!(true)));
    assert!((answer["links"]["a.png"]["secondsLeft"].as_i64().unwrap() - life(&answer)).abs() <= 3);
    let url = answer["links"]["a.png"]["url"].as_str().unwrap();
    assert!(url.starts_with("/uploads/a.png?lk=1&"), "{url}");
    let jti = carla.jti();
    assert!(!url.contains(&jti) && !url.contains(jti.split_once('.').unwrap().1), "no token id in an address");
    let (_, again) = api(&server, "/api/upload/links", Some(&carla.bearer), names.clone()).await;
    assert_eq!(again["links"]["a.png"]["url"], answer["links"]["a.png"]["url"], "asked twice, one address");

    save(&server, server.owner, None, json!({"linkHours": 1})).await;
    let (_, short) = api(&server, "/api/upload/links", Some(&carla.bearer), names.clone()).await;
    assert!((1795..=3600).contains(&life(&short)), "{short}");
    assert_eq!(short["renewBeforeSeconds"], 900);
    save(&server, server.owner, Some(0), json!({"linkHours": 168})).await;
    let (_, long) = api(&server, "/api/upload/links", Some(&carla.bearer), names.clone()).await;
    assert!((84 * 3600 - 5..=168 * 3600).contains(&life(&long)), "{long}");
    let (_, visitor) = api(&server, "/api/upload/links", Some(&guest(&server).await.bearer), names).await;
    assert!(life(&visitor) <= 24 * 3600, "{visitor}");
    assert_eq!(visitor["linkSeconds"], 86_400);

    // A token from before sign-ins had an id.
    let old = format!("Bearer {}", server.token(server.anna));
    let (status, answer) = api(&server, "/api/upload/links", Some(&old), json!({"names": ["a.png"]})).await;
    assert_eq!((status, &answer["links"], &answer["needsRefresh"]), (StatusCode::OK, &json!({}), &json!(true)));

    let many = |count: usize| json!({"names": (0..count).map(|n| format!("{n}.png")).collect::<Vec<_>>()});
    assert_eq!(api(&server, "/api/upload/links", Some(&carla.bearer), many(200)).await.0, StatusCode::OK);
    for bad in [many(201), many(0), json!({"names": ["a/b"]}), json!({"names": [".."]}), json!({"names": ["a?b"]}), json!({"names": ["x".repeat(256)]})] {
        assert_eq!(api(&server, "/api/upload/links", Some(&carla.bearer), bad).await.0, StatusCode::BAD_REQUEST);
    }
}

// ── Opening files ───────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn while_plain_links_work_nothing_is_refused_and_old_apps_are_counted() {
    let server = Server::start().await;
    put_file(&server, "a.png");
    put_file(&server, "icon.png");
    std::fs::write(server.file("admin_policies.json"), json!({"frontend_app_metadata": {"iconUrl": "/uploads/icon.png"}}).to_string()).unwrap();
    let id = member(&server, "carla").await;
    let carla = sign_in(&server, "carla", id).await;
    let link = carla.link(&server).await;
    let counted = || server.state.upload_links.plain_requests().0;
    for (address, headers, counts) in [
        ("/uploads/a.png", vec![], true),
        ("/uploads/a.png?v=2", vec![], true),
        ("/uploads/a.png?lk=0", vec![], false),
        ("/uploads/icon.png", vec![], false),
        (link.as_str(), vec![], false),
        ("/uploads/a.png", vec![("authorization", carla.bearer.as_str())], false),
        // An old app with a token that ran out, and a link that is no good.
        ("/uploads/a.png", vec![("authorization", "Bearer nonsense")], true),
        ("/uploads/a.png?lk=1&le=1&lu=1&lsi=a&li=1&ls=00", vec![], true),
    ] {
        let before = counted();
        let (status, _, body) = ask(&server, Method::GET, address, &headers, Value::Null).await;
        assert_eq!((status, body.as_slice()), (StatusCode::OK, BYTES), "{address}");
        assert_eq!(counted() - before, u64::from(counts), "{address} {headers:?}");
    }
    let shown = settings(&server, server.owner).await;
    assert_eq!(shown["plainLinkRequestsSinceStart"], json!(counted()));
    assert!(shown["lastPlainLinkRequestAt"].is_string() && shown["countingSince"].is_string());
    // A missing and a removed file answer as they always did.
    assert_eq!(opens(&server, "/uploads/missing.png").await, StatusCode::NOT_FOUND);
    server.state.upload_registry.revoke_canonical("a.png", server.state.wdb.engine(), 1).await.unwrap();
    assert_eq!(opens(&server, "/uploads/a.png").await, StatusCode::GONE);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_plain_links_a_file_needs_a_sign_in_or_a_link() {
    let server = strict().await;
    let id = member(&server, "carla").await;
    let carla = sign_in(&server, "carla", id).await;
    let visitor = guest(&server).await;
    for method in [Method::GET, Method::HEAD] {
        for address in ["/uploads/a.png", "/uploads/a.png?lk=0", "/uploads/a.png?lk=1"] {
            let (status, headers, _) = ask(&server, method.clone(), address, &[], Value::Null).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {address}");
            assert_eq!((&headers[header::WWW_AUTHENTICATE], &headers[header::CACHE_CONTROL]), (&"Bearer".parse().unwrap(), &"no-store".parse().unwrap()));
        }
        for credential in [&carla.bearer, &visitor.bearer, &server.bot_key] {
            assert_eq!(ask(&server, method.clone(), "/uploads/a.png", &[("authorization", credential)], Value::Null).await.0, StatusCode::OK);
        }
        for link in [carla.link(&server).await, visitor.link(&server).await] {
            assert_eq!(ask(&server, method.clone(), &link, &[], Value::Null).await.0, StatusCode::OK, "{method} {link}");
        }
    }
    let link = carla.link(&server).await;
    let (status, headers, body) = ask(&server, Method::GET, &link, &[("range", "bytes=2-5")], Value::Null).await;
    assert_eq!((status, body.as_slice()), (StatusCode::PARTIAL_CONTENT, b"cdef".as_slice()));
    assert_eq!(headers[header::CONTENT_RANGE], "bytes 2-5/26");
    assert_eq!(ask(&server, Method::GET, "/uploads/a.png", &[("range", "bytes=2-5")], Value::Null).await.0, StatusCode::UNAUTHORIZED);
    // Something added: then taking the signed part off could leave some of it.
    for added in ["&v=2", "&", "&x"] {
        assert_eq!(opens(&server, &format!("{link}{added}")).await, StatusCode::UNAUTHORIZED, "{added}");
    }
    // Another file with this file's link.
    put_file(&server, "b.png");
    assert_eq!(opens(&server, &link.replace("a.png", "b.png")).await, StatusCode::UNAUTHORIZED);
    // A refresh token or a password check is no sign-in.
    for token in [format!("Bearer {}", carla.refresh), format!("Bearer {}", stepup(&server, 0))] {
        assert_eq!(ask(&server, Method::GET, "/uploads/a.png", &[("authorization", &token)], Value::Null).await.0, StatusCode::UNAUTHORIZED);
    }
}

/// A stranger cannot tell a file that is there from one that is not.
#[tokio::test(flavor = "multi_thread")]
async fn a_stranger_gets_one_answer_for_every_file() {
    let server = strict().await;
    server.state.upload_registry.publish_bytes(&server.file("uploads"), server.state.wdb.engine(), "tagged.png", "t.png",
        None, None, Some(1), wabi_server::upload_registry::UploadKind::Attachment, BYTES).await.unwrap();
    let bearer = format!("Bearer {}", server.token(server.anna));
    let (_, headers, _) = ask(&server, Method::GET, "/uploads/tagged.png", &[("authorization", &bearer)], Value::Null).await;
    let etag = headers[header::ETAG].to_str().unwrap().to_owned();
    assert_eq!(ask(&server, Method::GET, "/uploads/tagged.png", &[("authorization", &bearer), ("if-none-match", &etag)], Value::Null).await.0, StatusCode::NOT_MODIFIED);
    assert_eq!(ask(&server, Method::GET, "/uploads/tagged.png", &[("if-none-match", &etag)], Value::Null).await.0, StatusCode::UNAUTHORIZED);
    server.state.upload_registry.revoke_canonical("tagged.png", server.state.wdb.engine(), 1).await.unwrap();
    let mut answers = Vec::new();
    for name in ["a.png", "tagged.png", "never-was.png"] {
        let (status, headers, body) = ask(&server, Method::GET, &format!("/uploads/{name}"), &[], Value::Null).await;
        let mut headers: Vec<_> = headers.iter().map(|(name, value)| format!("{name}: {value:?}")).collect();
        headers.sort();
        answers.push((status, headers, body));
    }
    assert_eq!(answers[0].0, StatusCode::UNAUTHORIZED);
    assert!(answers.iter().all(|answer| *answer == answers[0]), "{answers:?}");
    for (name, status) in [("tagged.png", StatusCode::GONE), ("never-was.png", StatusCode::NOT_FOUND)] {
        assert_eq!(ask(&server, Method::GET, &format!("/uploads/{name}"), &[("authorization", &bearer)], Value::Null).await.0, status);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_ends_with_its_time_and_with_a_shorter_setting() {
    let server = strict().await;
    let id = member(&server, "carla").await;
    let carla = sign_in(&server, "carla", id).await;
    let made = |left: i64| Link {
        user_id: id, sign_in: carla.jti().split_once('.').unwrap().0.into(), issued_at: now(), expires_at: now() + left,
    }.address(&server.state.config.jwt_secret, "a.png");
    assert_eq!(opens(&server, &made(5 * 3600)).await, StatusCode::OK);
    assert_eq!(opens(&server, &made(-1)).await, StatusCode::UNAUTHORIZED, "it ran out");
    assert_eq!(opens(&server, &made(12 * 3600 + 30)).await, StatusCode::OK, "a clock set back a little");
    assert_eq!(opens(&server, &made(12 * 3600 + 120)).await, StatusCode::UNAUTHORIZED);
    let long = made(5 * 3600);
    save(&server, server.owner, None, json!({"linkHours": 1})).await;
    assert_eq!(opens(&server, &long).await, StatusCode::UNAUTHORIZED, "older than the shorter setting");
    let short = carla.link(&server).await;
    assert_eq!(opens(&server, &short).await, StatusCode::OK);
    save(&server, server.owner, Some(0), json!({"linkHours": 12})).await;
    assert!(parse(&short).expires_at <= now() + 3600, "a longer setting does not lengthen it");
    // The day a guest's link lasts at most is in the link itself.
    save(&server, server.owner, Some(0), json!({"linkHours": 168})).await;
    let visitor = guest(&server).await.link(&server).await;
    assert!(parse(&visitor).expires_at <= now() + 24 * 3600);
    let yesterday = Link { expires_at: now() - 1, issued_at: now() - 24 * 3600, ..parse(&visitor) };
    assert_eq!(opens(&server, &yesterday.address(&server.state.config.jwt_secret, "a.png")).await, StatusCode::UNAUTHORIZED);
}

fn parse(address: &str) -> Link {
    let part = |key: &str| address.split(['?', '&']).find_map(|part| part.strip_prefix(&format!("{key}="))).unwrap().to_owned();
    Link { user_id: part("lu").parse().unwrap(), sign_in: part("lsi"), issued_at: part("li").parse().unwrap(), expires_at: part("le").parse().unwrap() }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ban_a_deactivated_account_and_a_sign_out_everywhere_end_links_at_once() {
    let server = strict().await;
    let id = member(&server, "carla").await;
    let link = sign_in(&server, "carla", id).await.link(&server).await;
    let bans = server.state.get_blacklist().await.unwrap();
    bans.add_user(id, "test", None).await.unwrap();
    assert_eq!(opens(&server, &link).await, StatusCode::UNAUTHORIZED, "banned");
    bans.remove_user(id).await.unwrap();
    assert_eq!(opens(&server, &link).await, StatusCode::OK);
    server.state.revoke_user(id).await.unwrap();
    assert_eq!(opens(&server, &link).await, StatusCode::UNAUTHORIZED, "signed out everywhere");
    let link = sign_in(&server, "carla", id).await.link(&server).await;
    assert_eq!(opens(&server, &link).await, StatusCode::OK, "a new sign-in");
    server.state.revoke_all_tokens().await.unwrap();
    assert_eq!(opens(&server, &link).await, StatusCode::UNAUTHORIZED, "everyone signed out");
    let link = sign_in(&server, "carla", id).await.link(&server).await;
    assert_eq!(opens(&server, &link).await, StatusCode::OK);
    server.state.wdb.delete_user(id as u64).await.unwrap();
    assert_eq!(opens(&server, &link).await, StatusCode::UNAUTHORIZED, "the account is gone");
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_out_ends_that_sign_ins_links_and_no_others() {
    let server = strict().await;
    let id = member(&server, "carla").await;
    let (one, two) = (sign_in(&server, "carla", id).await, sign_in(&server, "carla", id).await);
    let (link_one, link_two) = (one.link(&server).await, two.link(&server).await);
    assert_eq!(api(&server, "/api/auth/logout", Some(&one.bearer), Value::Null).await.0, StatusCode::OK);
    assert_eq!(opens(&server, &link_one).await, StatusCode::UNAUTHORIZED);
    assert_eq!(opens(&server, &link_two).await, StatusCode::OK);
    // Old entries are cleared away; this one outlives the longest link.
    server.state.revocations.write().await.prune_expired_jtis((now() + 7 * 24 * 3600 + 7200) as u64);
    assert_eq!(opens(&server, &link_one).await, StatusCode::UNAUTHORIZED);

    // A refresh token used twice ends its sign-in, and its links.
    let three = sign_in(&server, "carla", id).await;
    let link_three = three.link(&server).await;
    let again = json!({"refreshToken": three.refresh});
    let (status, renewed) = api(&server, "/api/auth/refresh", None, again.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(opens(&server, &link_three).await, StatusCode::OK, "a refresh keeps the sign-in and its links");
    // The new pair is in use. Until then the answer may have got lost, and asking again is no theft.
    let access = renewed["accessToken"].as_str().unwrap();
    wabi_server::auth_extractor::authenticate_access_token(&server.state, access).await.unwrap();
    api(&server, "/api/auth/refresh", None, again).await;
    assert_eq!(opens(&server, &link_three).await, StatusCode::UNAUTHORIZED);
    assert_eq!(opens(&server, &link_two).await, StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_password_change_ends_every_earlier_link() {
    let server = strict().await;
    let id = member(&server, "carla").await;
    let (here, there) = (sign_in(&server, "carla", id).await, sign_in(&server, "carla", id).await);
    let (before_here, before_there) = (here.link(&server).await, there.link(&server).await);
    let (status, answer) = api(&server, "/api/auth/change-password", Some(&here.bearer),
        json!({"currentPassword": PASSWORD, "newPassword": "made-up-password-2"})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(opens(&server, &before_here).await, StatusCode::UNAUTHORIZED);
    assert_eq!(opens(&server, &before_there).await, StatusCode::UNAUTHORIZED);
    let after = SignIn::of(&answer, here.id).link(&server).await;
    assert_eq!(opens(&server, &after).await, StatusCode::OK, "{after}");
    assert!(parse(&after).issued_at > parse(&before_here).issued_at);
}

#[tokio::test(flavor = "multi_thread")]
async fn guests_sent_out_lose_their_links() {
    let server = strict().await;
    let link = guest(&server).await.link(&server).await;
    assert_eq!(opens(&server, &link).await, StatusCode::OK);
    std::fs::write(server.file("admin_policies.json"), json!({"auth_policy": {"mode": "open", "allowGuest": false}}).to_string()).unwrap();
    wabi_server::guest_departure::enforce_guest_admission_at(&server.state, chrono::Utc::now().timestamp_micros()).await;
    assert_eq!(opens(&server, &link).await, StatusCode::UNAUTHORIZED);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_servers_own_public_pictures_open_for_everyone() {
    let server = strict().await;
    for name in ["icon.png", "banner.png", "desk.png", "still.png"] { put_file(&server, name); }
    let policies = |desk: bool| json!({
        "frontend_app_metadata": {"iconUrl": "/uploads/icon.png", "bannerUrl": "/uploads/banner.png",
            "deskBackgroundUrl": "/uploads/desk.png", "deskStillUrl": "/uploads/still.png"},
        "reference_desk_visibility": {"beforeSignIn": desk},
    }).to_string();
    for (desk, status) in [(true, StatusCode::OK), (false, StatusCode::UNAUTHORIZED)] {
        std::fs::write(server.file("admin_policies.json"), policies(desk)).unwrap();
        assert_eq!((opens(&server, "/uploads/icon.png").await, opens(&server, "/uploads/banner.png").await), (StatusCode::OK, StatusCode::OK));
        assert_eq!((opens(&server, "/uploads/desk.png").await, opens(&server, "/uploads/still.png").await), (status, status), "desk {desk}");
        assert_eq!(opens(&server, "/uploads/a.png").await, StatusCode::UNAUTHORIZED);
    }
    std::fs::write(server.file("admin_policies.json"), "damaged").unwrap();
    assert_eq!(opens(&server, "/uploads/icon.png").await, StatusCode::UNAUTHORIZED, "which pictures are public cannot be read");
}

#[tokio::test(flavor = "multi_thread")]
async fn many_files_open_at_once() {
    let server = std::sync::Arc::new(strict().await);
    let id = member(&server, "carla").await;
    let carla = sign_in(&server, "carla", id).await;
    let names: Vec<String> = (0..200).map(|n| format!("many-{n}.png")).collect();
    names.iter().for_each(|name| put_file(&server, name));
    let (_, answer) = api(&server, "/api/upload/links", Some(&carla.bearer), json!({"names": names})).await;
    let opened = futures::future::join_all(names.iter().map(|name| {
        let (server, address) = (server.clone(), answer["links"][name]["url"].as_str().unwrap().to_owned());
        async move { opens(&server, &address).await }
    })).await;
    assert!(opened.iter().all(|status| *status == StatusCode::OK));
}

/// A file a bot uploaded without a room follows the rule of every other file: no room is
/// asked, a stranger gets it only while plain links work, and a link of a person ends with a ban.
#[tokio::test(flavor = "multi_thread")]
async fn a_bots_file_without_a_room_is_no_exception() {
    let server = Server::start().await;
    let name = server.upload("", server.bot, BYTES).await;
    let address = format!("/uploads/{name}");
    assert_eq!(opens(&server, &address).await, StatusCode::OK, "as every file, while plain links work");
    assert_eq!(save(&server, server.owner, None, json!({"plainLinksWork": false})).await.0, StatusCode::OK);
    assert_eq!(opens(&server, &address).await, StatusCode::UNAUTHORIZED);
    let with = async |credential: String| ask(&server, Method::GET, &address, &[("authorization", &credential)], Value::Null).await.0;
    for who in [server.outsider, server.guest] {
        assert_eq!(with(format!("Bearer {}", server.token(who))).await, StatusCode::OK);
    }
    assert_eq!(with(server.bot_key.clone()).await, StatusCode::OK);
    // A bot gets no link to hand on. A person's ends with their ban.
    assert_eq!(api(&server, "/api/upload/links", Some(&server.bot_key), json!({"names": [name]})).await.0, StatusCode::FORBIDDEN);
    let id = member(&server, "carla").await;
    let signed = sign_in(&server, "carla", id).await;
    let (_, made) = api(&server, "/api/upload/links", Some(&signed.bearer), json!({"names": [name]})).await;
    let link = made["links"][&name]["url"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
    assert_eq!(opens(&server, &link).await, StatusCode::OK);
    server.state.get_blacklist().await.unwrap().add_user(id, "test", None).await.unwrap();
    assert_eq!(opens(&server, &link).await, StatusCode::UNAUTHORIZED);
}
