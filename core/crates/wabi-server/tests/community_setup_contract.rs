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
