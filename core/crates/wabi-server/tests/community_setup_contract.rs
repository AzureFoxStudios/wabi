//! Community set-up from a blueprint, through the real API on a server of its
//! own: a school with 18 classes, a small business, and what must not happen.
//! The blueprints are the ones the form in the app writes
//! (frontend/src/lib/communityBlueprint.test.ts). All people are made up.
use std::{collections::{BTreeMap, BTreeSet}, net::SocketAddr, path::Path, sync::Arc};

use axum::{body::{to_bytes, Body}, extract::ConnectInfo, http::{Request, StatusCode}, Router};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

const SETUP: &str = "/server-center/community-setup";

fn blueprint(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/blueprints").join(format!("{name}.json"));
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(), port: 0,
        data_dir: path.to_string_lossy().into_owned(), uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "community-setup-test-only".into(), turn_enabled: false, turn_uri: None, turn_secret: None,
        node_id: "test".into(), is_primary: true, server_role: ServerRole::Authority, authority_url: None,
        admin_user_ids: vec![], blacklist_file: path.join("blacklist").to_string_lossy().into_owned(), max_body_size: None,
        mesh_enabled: false, mesh_peers: vec![], lore: LoreAddonConfig::default(),
    }
}

#[derive(Clone)]
struct Server { state: Arc<AppState>, app: Router, dir: Arc<tempfile::TempDir>, owner: u64 }

impl Server {
    async fn start() -> Self {
        let dir = Arc::new(tempfile::tempdir().unwrap());
        let state = Arc::new(writer_drain::app_state(&config(dir.path())).await.unwrap());
        let app = create_api_router(state.clone()).with_state(state.clone());
        let owner = state.wdb.create_user("owner", None, "a-password-hash").await.unwrap();
        assert!(state.claim_ownership(owner as i64, "owner").await.unwrap());
        Self { state, app, dir, owner }
    }

    async fn person(&self, name: &str) -> u64 { self.state.wdb.create_user(name, None, "a-password-hash").await.unwrap() }

    /// A guest is an account without a password.
    async fn guest(&self, name: &str) -> u64 { self.state.wdb.create_user(name, None, "").await.unwrap() }

    async fn rank(&self, user: u64, rank: &str) {
        let row = json!({"userId": user, "workspaceId": "default-workspace", "role": rank, "assignedBy": self.owner});
        self.state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
    }

    fn token(&self, uid: u64, is_guest: bool) -> String {
        let now = chrono::Utc::now().timestamp();
        let claims = JwtClaims {
            sub: uid.to_string(), username: format!("account-{uid}"), is_guest, exp: now + 3600, iat: now,
            jti: uuid::Uuid::new_v4().to_string(), stepup: false, token_type: "access".into(),
        };
        let key = jsonwebtoken::EncodingKey::from_secret(self.state.config.jwt_secret.as_bytes());
        format!("Bearer {}", jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).unwrap())
    }

    async fn call_as(&self, credential: &str, method: &str, path: &str, body: &Value) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json")
            .header("authorization", credential)
            .body(if method == "GET" { Body::empty() } else { Body::from(body.to_string()) }).unwrap();
        static NEXT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(1);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed).to_be_bytes();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([10, 9, n[0], n[1]], 42001))));
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 8 << 20).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
    }

    async fn call(&self, who: u64, method: &str, path: &str, body: &Value) -> (StatusCode, Value) {
        self.call_as(&self.token(who, false), method, path, body).await
    }

    async fn preview(&self, blueprint: &Value) -> Value {
        let (status, body) = self.call(self.owner, "POST", &format!("{SETUP}/preview"), &json!({ "blueprint": blueprint })).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    async fn apply(&self, blueprint: &Value, digest: &str) -> (StatusCode, Value) {
        self.call(self.owner, "POST", &format!("{SETUP}/apply"), &json!({ "blueprint": blueprint, "digest": digest })).await
    }

    async fn build(&self, blueprint: &Value) -> Value {
        let shown = self.preview(blueprint).await;
        let (status, body) = self.apply(blueprint, shown["digest"].as_str().unwrap()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        shown
    }

    /// Give listed roles by name, the way staff do it in People.
    async fn give(&self, user: u64, names: &[&str]) {
        let (_, roles) = self.call(self.owner, "GET", "/server-center/community-roles", &Value::Null).await;
        let ids: Vec<&str> = names.iter().map(|name| roles["roles"].as_array().unwrap().iter()
            .find(|role| role["name"] == *name).unwrap_or_else(|| panic!("no role {name}"))["id"].as_str().unwrap()).collect();
        let (status, body) = self.call(self.owner, "PUT", &format!("/server-center/members/{user}/roles"), &json!({ "roleIds": ids })).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// Every room by its place, as in "M1 > M1/1 > English".
    async fn places(&self) -> BTreeMap<String, (String, ChannelKind)> {
        let channels = self.state.wdb.list_channels(None).await.unwrap();
        channels.iter().map(|channel| {
            let (mut place, mut up) = (channel.name.clone(), channel.parent_id.clone());
            while let Some(parent) = up.and_then(|id| channels.iter().find(|c| c.channel_id == id)) {
                place = format!("{} > {place}", parent.name);
                up = parent.parent_id.clone();
            }
            (place, (channel.channel_id.clone(), channel.channel_kind))
        }).collect()
    }

    /// The places of the rooms in somebody's own list.
    async fn sees(&self, credential: &str) -> BTreeSet<String> {
        let (status, body) = self.call_as(credential, "GET", "/channels", &Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let ids: BTreeSet<&str> = body["channels"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect();
        self.places().await.into_iter().filter(|(_, (id, _))| ids.contains(id.as_str())).map(|(place, _)| place).collect()
    }

    /// Everything a set-up could have changed, to compare.
    async fn all_there_is(&self) -> Value {
        let mut channels = self.state.wdb.list_channels(None).await.unwrap();
        channels.sort_by(|a, b| a.channel_id.cmp(&b.channel_id));
        let file = std::fs::read_to_string(self.dir.path().join("server_center.json")).ok();
        json!({ "channels": channels, "settings": file, "journal": self.dir.path().join("community_setup.json").exists() })
    }
}

const FOR_ALL: &[&str] = &["School announcements", "School wiki", "M1", "M2", "M3", "Clubs"];
fn class(name: &str) -> Vec<String> {
    let folder = format!("{} > {name}", &name[..2]);
    let mut rooms: Vec<String> = ["English", "Math", "Science", "Homework"].iter().map(|room| format!("{folder} > {room}")).collect();
    rooms.push(folder);
    rooms
}
fn places(parts: &[&[String]]) -> BTreeSet<String> {
    parts.iter().flat_map(|part| part.iter().cloned()).chain(FOR_ALL.iter().map(|name| name.to_string())).collect()
}

/// Every GET route of the API that names a room, from the generated route table.
fn room_reads() -> Vec<String> {
    let table: Value = serde_json::from_str(include_str!("../../../../docs/audits/authz-routes.json")).unwrap();
    let rows = table.as_array().or_else(|| table["routes"].as_array()).unwrap();
    let mut paths: Vec<String> = rows.iter().filter(|row| row["method"] == "GET" && row["gate"].is_null()).map(|row| row["path"].as_str().unwrap().to_owned())
        .filter(|path| path.contains("{channel_id}") || path.starts_with("/channels/{id}"))
        .map(|path| path.replace("{channel_id}", "ROOM").replace("/channels/{id}", "/channels/ROOM"))
        .map(|path| path.split('/').map(|part| if part.starts_with('{') { "1" } else { part }).collect::<Vec<_>>().join("/")).collect();
    paths.push("/whiteboard/boards/ROOM/document".into());
    paths
}

/// Nothing about this room gets to this person by any way in.
async fn cannot_reach(s: &Server, who: &str, credential: &str, place: &str, id: &str, kind: ChannelKind) {
    for path in room_reads() {
        let (status, body) = s.call_as(credential, "GET", &path.replace("ROOM", id), &Value::Null).await;
        assert!(!status.is_success(), "{who} reads {path} of {place}: {body}");
    }
    let (status, _) = s.call_as(credential, "GET", &format!("/channels/{id}"), &Value::Null).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{who} is told that {place} exists");
    let writes = [
        ("POST", format!("/channels/{id}/join"), json!({})),
        ("POST", "/messages".to_owned(), json!({ "channel_id": id, "content": "hello" })),
        ("POST", format!("/forum/{id}/threads"), json!({ "title": "hello", "content": "hello" })),
        ("POST", format!("/wiki/{id}/pages"), json!({ "title": "hello", "content": "hello" })),
        ("POST", format!("/projects/{id}/tasks"), json!({ "title": "hello" })),
        ("PATCH", format!("/channels/{id}"), json!({ "name": "mine" })),
        ("DELETE", format!("/channels/{id}"), json!({})),
    ];
    for (method, path, body) in writes {
        let (status, answer) = s.call_as(credential, method, &path, &body).await;
        assert!(status.is_client_error(), "{who} {method} {path} ({kind:?} {place}): {status} {answer}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_school_of_18_classes_and_nobody_in_the_wrong_one() {
    let s = Server::start().await;
    let plan = blueprint("school");
    let before = s.all_there_is().await;
    let shown = s.preview(&plan).await;
    assert_eq!(s.all_there_is().await, before, "a preview changed something");
    assert_eq!(shown["counts"], json!({ "folders": 23, "rooms": 78, "roles": 21 }));
    assert_eq!(shown["kept"], json!({ "rooms": 0, "roles": 0 }));

    // While it is built, somebody without a role and somebody without an account keep looking.
    let (student_c, guest) = (s.person("student-without-a-class").await, s.guest("visitor").await);
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let watch = |credential: String| {
        let (s, stop) = (s.clone(), stop.clone());
        tokio::spawn(async move {
            let (mut seen, mut looks) = (BTreeSet::new(), 0);
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                seen.extend(s.sees(&credential).await);
                // Not only the list: each room by its number, as soon as it is stored.
                for channel in s.state.wdb.list_channels(None).await.unwrap() {
                    let (status, body) = s.call_as(&credential, "GET", &format!("/channels/{}", channel.channel_id), &Value::Null).await;
                    if status == StatusCode::OK { seen.insert(body["name"].as_str().unwrap().to_owned()); }
                    looks += 1;
                    if stop.load(std::sync::atomic::Ordering::Relaxed) { break; }
                }
            }
            (seen, looks)
        })
    };
    let watchers = [watch(s.token(student_c, false)), watch(s.token(guest, true))];
    let (status, body) = s.apply(&plan, shown["digest"].as_str().unwrap()).await;
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    assert_eq!(status, StatusCode::OK, "{body}");
    for watcher in watchers {
        let (seen, looks) = watcher.await.unwrap();
        assert!(looks > 100, "nobody looked while it was built: {looks}");
        let extra: Vec<_> = seen.iter().filter(|place| !FOR_ALL.contains(&place.as_str())).collect();
        assert!(extra.is_empty(), "open for a moment: {extra:?}");
    }

    // What was made is what was shown.
    let places_made = s.places().await;
    assert_eq!(places_made.len(), 101);
    assert_eq!(places_made.keys().filter(|place| place.ends_with(" > English") || place.ends_with(" > Math") || place.ends_with(" > Science")).count(), 54);
    let shown_names: Vec<&str> = shown["rooms"].as_array().unwrap().iter().map(|room| room["name"].as_str().unwrap()).collect();
    assert_eq!(shown_names.len(), places_made.len());
    for channel in s.state.wdb.list_channels(None).await.unwrap() {
        assert!(!channel.description.unwrap_or_default().starts_with("wabi-setup"), "{} kept its marker", channel.name);
    }

    // People: roles are given as always.
    let (student_a, student_b) = (s.person("student-a").await, s.person("student-b").await);
    let (teacher, it_admin) = (s.person("teacher").await, s.person("it-admin").await);
    s.give(student_a, &["M1/1", "Art club"]).await;
    s.give(student_b, &["M1/2"]).await;
    s.give(teacher, &["Teachers", "M1/1", "M2/3"]).await;
    s.rank(it_admin, "Admin").await;
    let team: Vec<String> = ["Teachers", "Teachers > Staff room", "Teachers > Lesson planning"].map(str::to_owned).to_vec();
    let expected = [
        ("student a", s.token(student_a, false), places(&[&class("M1/1"), &["Clubs > Art club".to_owned()]])),
        ("student b", s.token(student_b, false), places(&[&class("M1/2")])),
        ("teacher", s.token(teacher, false), places(&[&class("M1/1"), &class("M2/3"), &team])),
        ("a member without a class", s.token(student_c, false), places(&[])),
        ("the IT admin", s.token(it_admin, false), places_made.keys().cloned().collect()),
        // The shared rooms are for members.
        ("a guest", s.token(guest, true), BTreeSet::new()),
    ];
    let mut tries = tokio::task::JoinSet::new();
    for (who, credential, rooms) in expected {
        assert_eq!(s.sees(&credential).await, rooms, "{who}");
        // By every way in, for one closed room of each class and kind; reading each
        // room's own page for all of them.
        let mut kinds = BTreeSet::new();
        for (place, (id, kind)) in places_made.clone() {
            let (status, _) = s.call_as(&credential, "GET", &format!("/channels/{id}"), &Value::Null).await;
            assert_eq!(status.is_success(), rooms.contains(&place), "{who}: {place} answers {status}");
            let folder = place.rsplit_once(" > ").map(|(folder, _)| folder.to_owned());
            if !rooms.contains(&place) && (kinds.insert(format!("{kind:?}")) || folder.as_deref() == Some("M1 > M1/2") || folder.as_deref() == Some("M1 > M1/1")) {
                let (s, credential) = (s.clone(), credential.clone());
                tries.spawn(async move { cannot_reach(&s, who, &credential, &place, &id, kind).await; });
            }
        }
    }
    while let Some(done) = tries.join_next().await { done.unwrap(); }

    // In a room of one's own everything works.
    let (english, _) = &places_made["M1 > M1/1 > English"];
    for user in [student_a, teacher] {
        assert_eq!(s.call(user, "POST", &format!("/channels/{english}/join"), &json!({})).await.0, StatusCode::OK);
        let (status, body) = s.call(user, "POST", "/messages", &json!({ "channel_id": english, "content": "Good morning" })).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(s.call(user, "GET", &format!("/messages/{english}"), &Value::Null).await.0, StatusCode::OK);
    }

    // A teacher holds no power over the server.
    assert!(!s.state.is_admin(teacher as i64).await && !s.state.has_role(teacher as i64, "Moderator").await);
    let news = &places_made["School announcements"].0;
    s.call(teacher, "POST", &format!("/channels/{news}/join"), &json!({})).await;
    for (method, path, body) in [
        ("POST", "/channels".to_owned(), json!({ "name": "mine" })),
        ("PATCH", format!("/channels/{english}"), json!({ "name": "mine" })),
        ("GET", "/server-center/community-roles".into(), Value::Null),
        ("PUT", format!("/server-center/members/{student_b}/roles"), json!({ "roleIds": [] })),
        ("GET", "/server-center/reports".into(), Value::Null),
        ("GET", "/server-center/bans".into(), Value::Null),
        ("POST", "/messages".into(), json!({ "channel_id": news, "content": "hello" })),
        ("GET", SETUP.into(), Value::Null),
    ] {
        let (status, answer) = s.call(teacher, method, &path, &body).await;
        assert!(status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED, "a teacher may {method} {path}: {status} {answer}");
    }

    // Who is in which class is told to that class and to staff.
    let roles_told = |body: &Value| -> BTreeSet<String> { body["roles"].as_array().unwrap().iter().map(|role| role["name"].as_str().unwrap().to_owned()).collect() };
    let (_, for_a) = s.call(student_a, "GET", "/server-center/role-holders", &Value::Null).await;
    assert_eq!(roles_told(&for_a), BTreeSet::from(["Art club".to_owned(), "M1/1".to_owned()]));
    let holders = for_a["holders"].as_object().unwrap();
    assert_eq!(holders.keys().cloned().collect::<BTreeSet<_>>(), BTreeSet::from([student_a.to_string(), teacher.to_string()]));
    assert_eq!(holders[&teacher.to_string()].as_array().unwrap().len(), 1, "student a learns of the teacher's other classes");
    for credential in [s.token(student_c, false), s.token(guest, true)] {
        let (_, welcome) = s.call_as(&credential, "GET", "/server-center/reception", &Value::Null).await;
        assert!(roles_told(&welcome).is_empty() && welcome["rooms"] == json!([]), "{welcome}");
    }
    let (_, for_admin) = s.call(it_admin, "GET", "/server-center/role-holders", &Value::Null).await;
    assert_eq!(roles_told(&for_admin).len(), 21);

    // Moved to another class: the old one is closed at once.
    s.give(student_a, &["M1/2"]).await;
    assert_eq!(s.sees(&s.token(student_a, false)).await, places(&[&class("M1/2")]));
    assert_eq!(s.call(student_a, "GET", &format!("/messages/{english}"), &Value::Null).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_small_business_from_the_same_form_and_the_same_code() {
    let s = Server::start().await;
    let shown = s.build(&blueprint("business")).await;
    assert_eq!(shown["counts"], json!({ "folders": 4, "rooms": 11, "roles": 4 }));
    let (seller, manager) = (s.person("seller").await, s.person("manager").await);
    s.give(seller, &["Sales"]).await;
    s.give(manager, &["Managers", "Workshop"]).await;
    let set = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<BTreeSet<_>>();
    assert_eq!(s.sees(&s.token(seller, false)).await, set(&["News", "Everyone", "How we work", "Sales", "Sales > Chat", "Sales > Jobs"]));
    assert_eq!(s.sees(&s.token(manager, false)).await, set(&["News", "Everyone", "How we work", "Managers", "Managers > Managers", "Managers > Plans",
        "Workshop", "Workshop > Chat", "Workshop > Jobs"]));
    // The third example builds too.
    let s = Server::start().await;
    s.build(&blueprint("community")).await;
}

#[tokio::test]
async fn a_wrong_blueprint_changes_nothing_and_says_where() {
    let s = Server::start().await;
    s.state.wdb.create_channel("general", ChannelKind::Text, s.owner, false).await.unwrap();
    let before = s.all_there_is().await;
    let change = |pointer: &str, to: Value| { let mut plan = blueprint("school"); *plan.pointer_mut(pointer).unwrap() = to; plan };
    let mut open_by_mistake = blueprint("school");
    open_by_mistake["rooms"][2]["acess"] = json!({ "who": "role", "role": "team" });
    let mut last_is_wrong = blueprint("school");
    last_is_wrong["rooms"].as_array_mut().unwrap().push(json!({ "key": "late", "kind": "text", "name": "Late", "parent": "nowhere" }));
    for (code, plan) in [
        ("version", json!({ "rooms": [] })), ("version", change("/version", json!(9))), ("shape", json!({ "version": 1, "name": "x" })),
        ("shape", open_by_mistake), ("no_such_folder", last_is_wrong), ("no_such_role", change("/rooms/2/access/role", json!("nobody"))),
        ("shape", change("/rooms/0/kind", json!("lore"))), ("shape", change("/rooms/0/access/who", json!("owner"))),
        ("same_name", change("/roles/1/name", json!("M1/2"))),
        ("too_many_rooms", { let mut plan = blueprint("school"); let row = plan["rooms"][0].clone(); plan["rooms"] = json!(vec![row; 501]); plan }),
    ] {
        for route in ["preview", "apply"] {
            let (status, body) = s.call(s.owner, "POST", &format!("{SETUP}/{route}"), &json!({ "blueprint": plan, "digest": "x" })).await;
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{code} {route}: {body}");
            assert!(body["problems"].as_array().unwrap().iter().any(|problem| problem["code"] == code), "{code}: {body}");
        }
    }
    // Agreed to something else, or to nothing.
    let (status, body) = s.apply(&blueprint("school"), "0000").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(s.all_there_is().await, before);
}

#[tokio::test]
async fn a_community_that_is_there_stays_as_it_is() {
    let s = Server::start().await;
    let (_, folder) = s.call(s.owner, "POST", "/channels", &json!({ "name": "Clubs", "channel_type": "category" })).await;
    let (_, old) = s.call(s.owner, "POST", "/channels", &json!({ "name": "Chess", "parent_id": folder["id"] })).await;
    let (_, closed) = s.call(s.owner, "POST", "/channels", &json!({ "name": "Office", "min_role": "admin" })).await;
    let (status, body) = s.call(s.owner, "PUT", "/server-center/community-roles", &json!({ "expectedRevision": 0,
        "roles": [{ "id": "community-chess", "name": "Chess", "selfAssignable": true }], "channelRoles": { (old["id"].as_str().unwrap()): "community-chess" } })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let member = s.person("member").await;
    s.give(member, &["Chess"]).await;
    let ids: Vec<String> = [&folder, &old, &closed].iter().map(|room| room["id"].as_str().unwrap().to_owned()).collect();
    let rows = |all: Vec<wabidb::domain::Channel>| all.into_iter().filter(|c| ids.contains(&c.channel_id)).map(|c| serde_json::to_value(c).unwrap()).collect::<Vec<_>>();
    let before = rows(s.state.wdb.list_channels(None).await.unwrap());

    let plan = blueprint("school");
    let shown = s.preview(&plan).await;
    assert_eq!(shown["kept"], json!({ "rooms": 3, "roles": 1 }));
    assert!(shown["warnings"].as_array().unwrap().iter().any(|w| w["code"] == "name_exists" && w["message"].as_str().unwrap().contains("Clubs")), "{shown}");
    // Something changed since the owner looked: they look again.
    let (_, late) = s.call(s.owner, "POST", "/channels", &json!({ "name": "Late" })).await;
    let (status, _) = s.apply(&plan, shown["digest"].as_str().unwrap()).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(s.state.wdb.list_channels(None).await.unwrap().len(), 4);

    // So is how long the new rooms keep messages, which the preview says.
    let shown = s.preview(&plan).await;
    assert_eq!(shown["retention"], "24h");
    let (_, privacy) = s.call(s.owner, "GET", "/server-center/privacy", &Value::Null).await;
    let mut policy = privacy["policy"].clone();
    policy["defaultRetention"] = json!("forever");
    let (status, body) = s.call(s.owner, "PUT", "/server-center/privacy", &policy).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(s.apply(&plan, shown["digest"].as_str().unwrap()).await.0, StatusCode::CONFLICT);
    assert_eq!(s.preview(&plan).await["retention"], "forever");

    let shown = s.build(&plan).await;
    let all = s.state.wdb.list_channels(None).await.unwrap();
    assert_eq!(all.len(), 4 + 101);
    assert_eq!(rows(all), before, "an existing room was changed");
    assert!(late["id"].is_string());
    let (_, roles) = s.call(s.owner, "GET", "/server-center/community-roles", &Value::Null).await;
    assert_eq!(roles["roles"][0]["id"], "community-chess");
    assert_eq!(roles["channelRoles"][old["id"].as_str().unwrap()], "community-chess");
    let (_, gates) = s.call(s.owner, "GET", "/server-center/channel-gates", &Value::Null).await;
    assert_eq!(gates["minRoles"][closed["id"].as_str().unwrap()], "admin");
    assert!(s.sees(&s.token(member, false)).await.contains("Clubs > Chess"));

    // The same press again answers the same and makes nothing.
    let (status, again) = s.apply(&plan, shown["digest"].as_str().unwrap()).await;
    assert_eq!((status, again["finished"]["rooms"].as_u64()), (StatusCode::OK, Some(101)), "{again}");
    // The same blueprint on purpose: its roles are there already, so it is refused as a whole.
    let (status, body) = s.call(s.owner, "POST", &format!("{SETUP}/preview"), &json!({ "blueprint": plan })).await;
    assert_eq!((status, body["problems"][0]["code"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("role_exists")));
    assert_eq!(s.state.wdb.list_channels(None).await.unwrap().len(), 4 + 101);
}

#[tokio::test]
async fn only_the_owner_in_person_sets_a_community_up() {
    let s = Server::start().await;
    let plan = blueprint("business");
    let digest = s.preview(&plan).await["digest"].clone();
    let admin = s.person("admin").await;
    s.rank(admin, "Admin").await;
    let moderator = s.person("moderator").await;
    s.rank(moderator, "Moderator").await;
    let bot = s.state.wdb.create_user("helper-bot", None, "dummy-bot-hash").await.unwrap();
    let (key, _) = s.state.bot_registry.create(bot).await.unwrap();
    let before = s.all_there_is().await;
    for (who, credential) in [("admin", s.token(admin, false)), ("moderator", s.token(moderator, false)), ("member", s.token(s.person("member").await, false)),
        ("guest", s.token(s.guest("visitor").await, true)), ("bot", format!("Bot {key}")), ("nobody", "Bearer nothing".into())] {
        for (method, route) in [("GET", ""), ("POST", "/preview"), ("POST", "/apply"), ("POST", "/resume"), ("POST", "/abandon")] {
            let (status, body) = s.call_as(&credential, method, &format!("{SETUP}{route}"), &json!({ "blueprint": plan, "digest": digest })).await;
            assert!(status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED, "{who} {method} {route}: {status} {body}");
        }
    }
    assert_eq!(s.all_there_is().await, before);
    // Nothing waits: there is nothing to go on with or to take back.
    for route in ["resume", "abandon"] {
        assert_eq!(s.call(s.owner, "POST", &format!("{SETUP}/{route}"), &json!({})).await.0, StatusCode::NOT_FOUND);
    }
}

#[tokio::test]
async fn the_mark_of_an_unfinished_room_is_nobodys_to_write() {
    let s = Server::start().await;
    let (_, room) = s.call(s.owner, "POST", "/channels", &json!({ "name": "general" })).await;
    let path = format!("/channels/{}", room["id"].as_str().unwrap());
    let (status, _) = s.call(s.owner, "PATCH", &path, &json!({ "description": "wabi-setup:v1:x:y" })).await;
    assert!(!status.is_success());
    assert_eq!(s.call(s.owner, "GET", &path, &Value::Null).await.0, StatusCode::OK);
}

// ─── Coming in: links for a group, waiting for a role, the first owner ─────

impl Server {
    /// A sign-up as the join page sends it, from this address.
    async fn sign_up_from(&self, address: [u8; 4], name: &str, more: Value) -> (StatusCode, Value) {
        let mut body = json!({ "username": name, "handle": name, "password": "long enough to pass" });
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let mut request = Request::builder().method("POST").uri("/auth/register").header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from((address, 42002))));
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        (status, serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap())
    }

    async fn role(&self, name: &str) -> String {
        let (_, roles) = self.call(self.owner, "GET", "/server-center/community-roles", &Value::Null).await;
        roles["roles"].as_array().unwrap().iter().find(|role| role["name"] == name).unwrap()["id"].as_str().unwrap().to_owned()
    }

    async fn link(&self, uses: u32, role: &str) -> Value {
        let (status, link) = self.call(self.owner, "POST", "/invites", &json!({ "expiresInHours": 24, "uses": uses, "roleId": self.role(role).await })).await;
        assert_eq!(status, StatusCode::OK, "{link}");
        link
    }

    async fn joining(&self, mode: &str) {
        let (status, body) = self.call(self.owner, "POST", "/admin/policies/auth_policy",
            &json!({ "mode": mode, "allowRegister": mode != "closed", "allowGuest": false, "emailVerifyRequired": false })).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
}

const SCHOOL_WIFI: [u8; 4] = [203, 0, 113, 7];

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_link_lets_in_a_class_and_gives_its_role() {
    let s = Server::start().await;
    s.build(&blueprint("school")).await;
    s.joining("invite").await;
    let link = s.link(30, "M1/1").await;
    assert_eq!((&link["uses"], link["roleId"].is_string()), (&json!(30), true));
    let token = link["token"].as_str().unwrap().to_owned();

    // The whole class from the one address of the school, some at the same moment.
    let mut class_comes = tokio::task::JoinSet::new();
    for n in 0..34 {
        let (s, token) = (s.clone(), token.clone());
        class_comes.spawn(async move {
            // Too many passwords at one moment: the join page waits and asks again, and so does this.
            loop {
                let answer = s.sign_up_from(SCHOOL_WIFI, &format!("pupil{n}"), json!({ "inviteToken": token })).await;
                if answer.0 != StatusCode::TOO_MANY_REQUESTS { return answer; }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            }
        });
    }
    let (mut inside, mut refused) = (vec![], 0);
    while let Some(answer) = class_comes.join_next().await {
        match answer.unwrap() {
            (StatusCode::OK, body) => inside.push(body["user"]["id"].as_u64().unwrap()),
            (StatusCode::FORBIDDEN, _) => refused += 1,
            other => panic!("{other:?}"),
        }
    }
    assert_eq!((inside.len(), refused), (30, 4), "as many as the link is for");
    for pupil in &inside {
        assert_eq!(s.sees(&s.token(*pupil, false)).await, places(&[&class("M1/1")]));
        assert!(!s.state.is_admin(*pupil as i64).await && !s.state.has_role(*pupil as i64, "Moderator").await);
    }
    let (_, list) = s.call(s.owner, "GET", "/invites", &Value::Null).await;
    assert_eq!((&list["invites"][0]["used"], &list["invites"][0]["consumed"]), (&json!(30), &json!(true)), "{list}");
    assert!(!list.to_string().contains(&token), "the list tells the link again");

    // A wrong name does not use the link up, and somebody without a link is counted by address as before.
    let link = s.link(2, "M1/2").await;
    let with = json!({ "inviteToken": link["token"] });
    assert_eq!(s.sign_up_from(SCHOOL_WIFI, "pupil0", with.clone()).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(s.sign_up_from(SCHOOL_WIFI, "nok", with.clone()).await.0, StatusCode::OK);
    s.joining("open").await;
    let mut alone = vec![];
    for n in 0..12 { alone.push(s.sign_up_from([203, 0, 113, 9], &format!("alone{n}"), json!({})).await.0); }
    assert_eq!(alone.iter().filter(|status| **status == StatusCode::OK).count(), 10);
    // A made-up link counts for the address too.
    for _ in 0..12 { assert!(!s.sign_up_from([203, 0, 113, 11], "guesser", json!({ "inviteToken": "ab".repeat(32) })).await.0.is_success()); }
    assert_eq!(s.sign_up_from([203, 0, 113, 11], "guesser", json!({})).await.0, StatusCode::FORBIDDEN);

    // A server that is closed stays closed.
    s.joining("closed").await;
    assert_eq!(s.sign_up_from(SCHOOL_WIFI, "somchai", with.clone()).await.0, StatusCode::FORBIDDEN);
    s.joining("invite").await;
    // Withdrawn: what it still had is gone.
    let (status, _) = s.call(s.owner, "DELETE", &format!("/invites/{}", link["id"].as_str().unwrap()), &json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(s.sign_up_from(SCHOOL_WIFI, "somchai", with).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_link_for_a_group_is_the_owners_and_ends_with_its_role() {
    let s = Server::start().await;
    s.build(&blueprint("business")).await;
    let admin = s.person("admin").await;
    s.rank(admin, "Admin").await;
    let (sales, workshop) = (s.role("Sales").await, s.role("Workshop").await);
    let ask = json!({ "expiresInHours": 24, "uses": 5, "roleId": sales });
    for who in [admin, s.person("member").await] {
        assert_eq!(s.call(who, "POST", "/invites", &ask).await.0, StatusCode::FORBIDDEN);
    }
    // Only a listed role, never a rank; and not for a whole town.
    for wrong in [json!({ "roleId": "Admin" }), json!({ "roleId": "admin" }), json!({ "uses": 0 }), json!({ "uses": 501 })] {
        let mut body = ask.clone();
        body.as_object_mut().unwrap().extend(wrong.as_object().unwrap().clone());
        assert_eq!(s.call(s.owner, "POST", "/invites", &body).await.0, StatusCode::BAD_REQUEST, "{body}");
    }
    let link = s.link(5, "Workshop").await;
    let (_, now) = s.call(s.owner, "GET", "/server-center/community-roles", &Value::Null).await;
    let roles: Vec<Value> = now["roles"].as_array().unwrap().iter().filter(|role| role["id"] != json!(workshop)).cloned().collect();
    let gates: serde_json::Map<String, Value> = now["channelRoles"].as_object().unwrap().iter().filter(|(_, role)| **role != json!(workshop)).map(|(room, role)| (room.clone(), role.clone())).collect();
    let (status, body) = s.call(s.owner, "PUT", "/server-center/community-roles", &json!({ "expectedRevision": now["revision"], "roles": roles, "channelRoles": gates })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(s.sign_up_from(SCHOOL_WIFI, "late", json!({ "inviteToken": link["token"] })).await.0, StatusCode::FORBIDDEN);
    assert!(s.state.wdb.get_user_by_username("late").await.unwrap().is_none());
}

#[tokio::test]
async fn new_members_are_told_to_wait_and_staff_see_who_does() {
    let s = Server::start().await;
    let waiting = "/server-center/waiting-members";
    let told = async |who: &str| s.call_as(who, "GET", "/server-center/reception", &Value::Null).await.1["waitingForRole"].clone();
    let early = s.person("early").await;
    assert_eq!(told(&s.token(early, false)).await, json!(false), "off until somebody turns it on");
    let plan = blueprint("school");
    assert_eq!(plan["newMembersWait"], json!(true));
    let shown = s.build(&plan).await;
    assert_eq!(shown["newMembersWait"], json!(true));

    let (admin, moderator, late) = (s.person("admin").await, s.person("moderator").await, s.person("late").await);
    s.rank(admin, "Admin").await;
    s.rank(moderator, "Moderator").await;
    // A bot is known by its key, not by its account; a new server has one.
    let bot = s.state.wdb.create_user("helper-bot", None, "dummy-bot-hash").await.unwrap();
    s.state.bot_registry.create(bot).await.unwrap();
    let guest = s.guest("visitor").await;
    for (who, waits) in [(s.token(early, false), true), (s.token(late, false), true), (s.token(admin, false), false),
        (s.token(moderator, false), false), (s.token(s.owner, false), false), (s.token(guest, true), false)] {
        assert_eq!(told(&who).await, json!(waits));
    }
    // Whoever can give a role sees who has none; nobody else.
    for who in [moderator, late] {
        for (method, body) in [("GET", Value::Null), ("PUT", json!({ "on": false }))] {
            assert!(matches!(s.call(who, method, waiting, &body).await.0, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED));
        }
    }
    let names = |list: &Value| list["members"].as_array().unwrap().iter().map(|one| one["username"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let (_, list) = s.call(admin, "GET", waiting, &Value::Null).await;
    assert!(names(&list).starts_with(&["early".to_owned(), "late".to_owned()]), "{list}");
    assert!(!names(&list).iter().any(|name| ["owner", "admin", "moderator", "visitor", "helper-bot"].contains(&name.as_str())), "{list}");
    s.give(early, &["M1/1"]).await;
    assert_eq!(told(&s.token(early, false)).await, json!(false));
    let (_, list) = s.call(admin, "GET", waiting, &Value::Null).await;
    assert!(!names(&list).contains(&"early".to_owned()));
    assert_eq!(s.call(admin, "PUT", waiting, &json!({ "on": false })).await.0, StatusCode::OK);
    assert_eq!(told(&s.token(late, false)).await, json!(false));
    assert_eq!(s.call(admin, "GET", waiting, &Value::Null).await.1, json!({ "on": false, "total": 0, "members": [] }));
}

#[tokio::test]
async fn the_first_owner_chooses_how_long_messages_are_kept() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let state = Arc::new(writer_drain::app_state(&config(dir.path())).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    let mut s = Server { state, app, dir, owner: 0 };
    let rooms = json!([{ "name": "general", "kind": "text" }]);
    let (status, _) = s.sign_up_from(SCHOOL_WIFI, "mali", json!({ "starterChannels": rooms, "defaultRetention": "a while" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, owner) = s.sign_up_from(SCHOOL_WIFI, "mali", json!({ "starterChannels": rooms, "defaultRetention": "forever" })).await;
    assert_eq!(status, StatusCode::OK, "{owner}");
    s.owner = owner["user"]["id"].as_u64().unwrap();
    assert_eq!(s.call(s.owner, "GET", "/server-center/privacy", &Value::Null).await.1["policy"]["defaultRetention"], "forever");
    let kept = wabi_server::api::retention_policy::all(&s.state.config.data_dir).unwrap();
    assert_eq!(kept.values().map(String::as_str).collect::<Vec<_>>(), ["forever"]);
    assert_eq!(s.preview(&blueprint("business")).await["retention"], "forever");
    // Nobody else chooses it this way.
    assert_eq!(s.sign_up_from(SCHOOL_WIFI, "nok", json!({ "defaultRetention": "live" })).await.0, StatusCode::BAD_REQUEST);
}

// ─── Rooms made by hand in a closed folder ─────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_room_added_to_a_closed_folder_is_for_the_same_people_from_its_first_moment() {
    let s = Server::start().await;
    s.build(&blueprint("school")).await;
    let places_now = s.places().await;
    let id = |place: &str| places_now[place].0.clone();
    let (pupil, other, admin) = (s.person("pupil").await, s.person("other").await, s.person("admin").await);
    s.give(pupil, &["M1/1"]).await;
    s.give(other, &["M1/2"]).await;
    s.rank(admin, "Admin").await;
    // Somebody from another class looks all the time.
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let watcher = {
        let (s, stop, credential) = (s.clone(), stop.clone(), s.token(other, false));
        tokio::spawn(async move {
            let mut seen = BTreeSet::new();
            while !stop.load(std::sync::atomic::Ordering::Relaxed) { seen.extend(s.sees(&credential).await); }
            seen
        })
    };
    let make = async |name: &str, parent: &str, more: Value| {
        let mut body = json!({ "name": name, "parent_id": parent });
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let (status, room) = s.call(admin, "POST", "/channels", &body).await;
        assert_eq!(status, StatusCode::OK, "{room}");
        room
    };
    let class_folder = id("M1 > M1/1");
    for (name, kind) in [("Trip", "text"), ("Talk", "voice"), ("Notes", "wiki"), ("Questions", "forum"), ("Photos", "gallery")] {
        make(name, &class_folder, json!({ "channel_type": kind })).await;
    }
    // A folder in it has no gate of its own; what is made there still belongs to the class.
    let inner = make("Term 2", &class_folder, json!({ "channel_type": "category" })).await;
    make("Exams", inner["id"].as_str().unwrap(), json!({})).await;
    // Said on purpose: another choice holds.
    make("For staff", &class_folder, json!({ "min_role": "moderator" })).await;
    make("Open day", &class_folder, json!({ "folder_access": false })).await;
    // In a folder for members, and outside of folders.
    make("Lost and found", &id("M1"), json!({})).await;
    make("Lounge", "", json!({})).await;
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    let seen_meanwhile = watcher.await.unwrap();

    let new_ones = |seen: BTreeSet<String>| seen.into_iter().filter(|place| !places_now.contains_key(place)).map(|place| place.rsplit(" > ").next().unwrap().to_owned()).collect::<BTreeSet<_>>();
    let set = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<BTreeSet<_>>();
    assert_eq!(new_ones(s.sees(&s.token(pupil, false)).await), set(&["Trip", "Talk", "Notes", "Questions", "Photos", "Term 2", "Exams", "Open day", "Lost and found", "Lounge"]));
    let others = set(&["Open day", "Lost and found", "Lounge"]);
    assert_eq!(new_ones(s.sees(&s.token(other, false)).await), others);
    assert!(new_ones(seen_meanwhile.clone()).is_subset(&others), "open for a moment: {seen_meanwhile:?}");
    assert_eq!(new_ones(s.sees(&s.token(s.guest("visitor").await, true)).await), set(&["Open day", "Lounge"]), "a guest is no member");
    let made = s.places().await;
    for name in ["Trip", "Notes", "Term 2 > Exams", "For staff"] {
        let place = format!("M1 > M1/1 > {name}");
        let (room, kind) = made[&place].clone();
        cannot_reach(&s, "a pupil of another class", &s.token(other, false), &place, &room, kind).await;
    }
    // The roles screen of before must not save over it.
    let (_, roles) = s.call(s.owner, "GET", "/server-center/community-roles", &Value::Null).await;
    assert_eq!(roles["channelRoles"][&made["M1 > M1/1 > Trip"].0], roles["channelRoles"][&class_folder]);
    let revision = roles["revision"].as_u64().unwrap();
    make("Later", &class_folder, json!({})).await;
    let (status, _) = s.call(s.owner, "PUT", "/server-center/community-roles", &json!({ "expectedRevision": revision, "roles": roles["roles"], "channelRoles": roles["channelRoles"] })).await;
    assert_eq!(status, StatusCode::CONFLICT);
}

fn several() -> Value {
    json!({ "version": 1, "name": "Raft",
        "roles": [{ "key": "crew", "name": "Crew", "hidden": true }, { "key": "captain", "name": "Captain", "hidden": true }],
        "rooms": [
            { "key": "hall", "kind": "text", "name": "Hall", "access": { "who": "members" } },
            { "key": "both", "kind": "text", "name": "Both", "access": { "who": "role", "roles": ["crew", "captain"] } },
            { "key": "deck", "kind": "folder", "name": "Deck", "access": { "who": "role", "roles": ["crew", "captain"] } },
            { "key": "talk", "kind": "text", "name": "Talk", "parent": "deck" },
            { "key": "crew", "kind": "text", "name": "Crew only", "access": { "who": "role", "role": "crew" } }
        ] })
}

#[tokio::test]
async fn several_roles_open_a_room_for_either_of_them() {
    let s = Server::start().await;
    let plan = several();
    let shown = s.preview(&plan).await;
    let both = shown["rooms"].as_array().unwrap().iter().find(|room| room["key"] == "both").unwrap();
    assert_eq!(both["access"], json!({ "who": "role", "roles": ["crew", "captain"] }));
    assert_eq!(both["roleName"], "Crew or Captain");
    let talk = shown["rooms"].as_array().unwrap().iter().find(|room| room["key"] == "talk").unwrap();
    assert_eq!((talk["inherited"].as_bool(), talk["roleName"].as_str()), (Some(true), Some("Crew or Captain")));
    // Plans from before still name one role.
    let old = s.preview(&blueprint("business")).await;
    let sales = old["rooms"].as_array().unwrap().iter().find(|room| room["key"] == "g1").unwrap();
    assert_eq!(sales["access"], json!({ "who": "role", "role": "g1" }));

    let (crew, captain, other) = (s.person("crew").await, s.person("captain").await, s.person("other").await);
    s.build(&plan).await;
    s.give(crew, &["Crew"]).await;
    s.give(captain, &["Captain"]).await;
    let set = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<BTreeSet<_>>();
    assert_eq!(s.sees(&s.token(crew, false)).await, set(&["Hall", "Both", "Deck", "Deck > Talk", "Crew only"]));
    assert_eq!(s.sees(&s.token(captain, false)).await, set(&["Hall", "Both", "Deck", "Deck > Talk"]));
    assert_eq!(s.sees(&s.token(other, false)).await, set(&["Hall"]));
    let places = s.places().await;
    cannot_reach(&s, "somebody with neither role", &s.token(other, false), "Both", &places["Both"].0, ChannelKind::Text).await;
    cannot_reach(&s, "Captain", &s.token(captain, false), "Crew only", &places["Crew only"].0, ChannelKind::Text).await;

    // Wrong plans are refused with a reason, and change nothing.
    let before = s.all_there_is().await;
    for (code, access) in [
        ("no_such_role", json!({ "who": "role", "roles": ["crew", "nobody"] })),
        ("same_role", json!({ "who": "role", "roles": ["crew", "crew"] })),
        ("too_many_room_roles", json!({ "who": "role", "roles": (0..65).map(|n| format!("r{n}")).collect::<Vec<_>>() })),
    ] {
        let mut bad = several();
        bad["rooms"][1]["access"] = access;
        let (status, body) = s.call(s.owner, "POST", &format!("{SETUP}/preview"), &json!({ "blueprint": bad })).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{code}: {body}");
        assert!(body["problems"].as_array().unwrap().iter().any(|problem| problem["code"] == code), "{code}: {body}");
    }
    assert_eq!(s.all_there_is().await, before);
}
