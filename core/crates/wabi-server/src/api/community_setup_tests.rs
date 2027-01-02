//! A set-up that is cut off at every point where it can be, on real files: the
//! server is closed, opened again from disk, looked at, and goes on.
use super::*;
use crate::config::{LoreAddonConfig, ServerConfig, ServerRole};
use std::{cell::Cell, collections::BTreeSet, path::Path};

thread_local! { static LEFT: Cell<Option<usize>> = const { Cell::new(None) }; }

pub(super) fn step_reached() -> Result<()> {
    LEFT.with(|left| match left.get() {
        Some(0) => Err(AppError::Internal("power cut".into())),
        Some(more) => { left.set(Some(more - 1)); Ok(()) }
        None => Ok(()),
    })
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

/// Opened again after a stop, too: the lock of the stopped one may take a moment to go.
async fn open(path: &Path) -> Arc<AppState> {
    for _ in 0..500 {
        match AppState::new(config(path)).await {
            Ok(state) => return Arc::new(state),
            Err(error) if matches!(error.downcast_ref(), Some(wabidb::error::WabiError::AlreadyRunning)) => {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            Err(error) => panic!("{error:?}"),
        }
    }
    panic!("the data stayed locked");
}

fn person(id: u64) -> AuthUser {
    let now = chrono::Utc::now().timestamp();
    AuthUser { user_id: id as i64, username: format!("account-{id}"), is_guest: false, jti: "test".into(), exp: now + 3600, iat: now, is_bot: false }
}

fn blueprint() -> Value {
    json!({ "version": 1, "name": "Workshop", "newMembersWait": true,
        "roles": [{ "key": "paint", "name": "Paint", "hidden": true }, { "key": "wood", "name": "Wood", "hidden": true }],
        "rooms": [
            { "key": "news", "kind": "text", "name": "News", "access": { "who": "everyone" } },
            { "key": "paint", "kind": "folder", "name": "Paint", "access": { "who": "role", "role": "paint" } },
            { "key": "paint-jobs", "kind": "text", "name": "Jobs", "parent": "paint", "description": "What to paint" },
            { "key": "wood", "kind": "folder", "name": "Wood", "access": { "who": "role", "role": "wood" } },
            { "key": "wood-jobs", "kind": "voice", "name": "Jobs", "parent": "wood" },
            { "key": "books", "kind": "wiki", "name": "Books", "access": { "who": "admins" } }
        ] })
}

struct People { owner: u64, painter: u64, outsider: u64 }

async fn start(path: &Path) -> (Arc<AppState>, People) {
    let state = open(path).await;
    let mut ids = Vec::new();
    for name in ["owner", "painter", "outsider"] { ids.push(state.wdb.create_user(name, None, "a-password-hash").await.unwrap()); }
    assert!(state.claim_ownership(ids[0] as i64, "owner").await.unwrap());
    (state, People { owner: ids[0], painter: ids[1], outsider: ids[2] })
}

async fn agreed(state: &Arc<AppState>, owner: u64) -> String {
    let blueprint = setup::read(&blueprint()).unwrap();
    let _ = owner;
    match compare(state, &blueprint).await.unwrap() { Ok(compared) => compared.digest, Err(problems) => panic!("{problems:?}") }
}

async fn names_seen(state: &AppState, user: u64) -> BTreeSet<String> {
    crate::channel_access::discoverable_channels(state, user as i64).await.unwrap().into_iter()
        .map(|channel| format!("{}{}", channel.name, if channel.channel_kind == wabidb::domain::ChannelKind::Category { "/" } else { "" })).collect()
}

/// Nobody sees a room before it has its gate, nor ever one that is not for them.
async fn nothing_too_open(state: &AppState, people: &People, when: &str) {
    let seen = names_seen(state, people.outsider).await;
    assert!(seen.is_subset(&BTreeSet::from(["News".to_owned()])), "{when}: an outsider sees {seen:?}");
    let guest = names_seen(state, 0).await;
    assert!(guest.is_subset(&BTreeSet::from(["News".to_owned()])), "{when}: no account sees {guest:?}");
    for channel in state.wdb.list_channels(None).await.unwrap() {
        if channel.name != "News" {
            let answer = crate::channel_access::require_access(state, people.outsider as i64, &channel.channel_id).await;
            assert!(matches!(answer, Err(AppError::NotFound(_))), "{when}: {} answers {answer:?}", channel.name);
        }
        if setup::is_unfinished(&channel) {
            assert!(!matches!(crate::channel_access::channel_role_allows(state, people.owner as i64, &channel.channel_id).await, Ok(true)), "{when}");
        }
    }
}

async fn finished_right(state: &Arc<AppState>, people: &People, when: &str) {
    let channels = state.wdb.list_channels(None).await.unwrap();
    let mut made: Vec<(String, u8, Option<String>, Option<String>)> = channels.iter().map(|channel| {
        let parent = channel.parent_id.as_ref().map(|id| channels.iter().find(|c| c.channel_id == *id).unwrap().name.clone());
        (channel.name.clone(), channel.channel_kind as u8, parent, channel.description.clone().filter(|text| !text.is_empty()))
    }).collect();
    made.sort();
    let mut wanted = vec![
        ("News".to_owned(), 0, None, None), ("Paint".into(), 10, None, None), ("Wood".into(), 10, None, None), ("Books".into(), 6, None, None),
        ("Jobs".into(), 0, Some("Paint".to_owned()), Some("What to paint".to_owned())), ("Jobs".into(), 1, Some("Wood".into()), None),
    ];
    wanted.sort();
    assert_eq!(made, wanted, "{when}");
    let now = server_center::access_now(state).await;
    assert_eq!(now.roles.iter().map(|role| role.name.as_str()).collect::<Vec<_>>(), ["Paint", "Wood"], "{when}");
    assert_eq!((now.min_roles.len(), now.listed_roles.len()), (1, 4), "{when}");
    assert!(now.wait_for_role, "{when}");
    let journal = state.community_setups.journal().unwrap();
    assert!(journal.running.is_none() && journal.finished.len() == 1, "{when}");
    for channel in &channels {
        assert!(crate::channel_access::is_member(state, people.owner as i64, &channel.channel_id).await.unwrap(), "{when}: the owner is in {}", channel.name);
    }
}

#[tokio::test]
async fn cut_off_anywhere_it_stays_closed_and_goes_on_without_doubles() {
    let mut cut = 0;
    loop {
        let dir = tempfile::tempdir().unwrap();
        let (state, people) = start(dir.path()).await;
        let input = ApplyInput { blueprint: blueprint(), digest: agreed(&state, people.owner).await };
        LEFT.with(|left| left.set(Some(cut)));
        let answer = apply(State(state.clone()), person(people.owner), Json(input)).await;
        LEFT.with(|left| left.set(None));
        let when = format!("cut at {cut}");
        if let Ok(answer) = answer {
            assert_eq!(answer.status(), StatusCode::OK, "{when}");
            assert!(cut > 15, "the points to cut at went missing: {cut}");
            finished_right(&state, &people, "not cut").await;
            nothing_too_open(&state, &people, "not cut").await;
            break;
        }
        nothing_too_open(&state, &people, &when).await;
        drop(state);

        // Cut a second time while it goes on, one point later, and then let it end.
        let state = open(dir.path()).await;
        nothing_too_open(&state, &people, &format!("{when}, opened again")).await;
        LEFT.with(|left| left.set(Some(1)));
        let _ = resume(State(state.clone()), person(people.owner)).await;
        LEFT.with(|left| left.set(None));
        nothing_too_open(&state, &people, &format!("{when}, twice")).await;
        drop(state);

        let state = open(dir.path()).await;
        match resume(State(state.clone()), person(people.owner)).await {
            Ok(answer) => assert_eq!(answer.status(), StatusCode::OK, "{when}"),
            // The second try came to the end already.
            Err(AppError::NotFound(_)) => {}
            Err(error) => panic!("{when}: {error}"),
        }
        finished_right(&state, &people, &when).await;
        nothing_too_open(&state, &people, &format!("{when}, done")).await;
        cut += 1;
    }
}

#[tokio::test]
async fn cut_off_anywhere_it_can_be_taken_back() {
    let mut cut = 0;
    loop {
        let dir = tempfile::tempdir().unwrap();
        let (state, people) = start(dir.path()).await;
        let kept = state.wdb.create_channel("Before", wabidb::domain::ChannelKind::Text, people.owner, false).await.unwrap();
        let input = ApplyInput { blueprint: blueprint(), digest: agreed(&state, people.owner).await };
        LEFT.with(|left| left.set(Some(cut)));
        let answer = apply(State(state.clone()), person(people.owner), Json(input)).await;
        LEFT.with(|left| left.set(None));
        if answer.is_ok() { break; }
        drop(state);
        let state = open(dir.path()).await;
        assert!(abandon(State(state.clone()), person(people.painter)).await.is_err());
        let answer = abandon(State(state.clone()), person(people.owner)).await.unwrap_or_else(|error| panic!("cut at {cut}: {error}"));
        assert_eq!(answer.status(), StatusCode::OK);
        let left = state.wdb.list_channels(None).await.unwrap();
        assert!(left.iter().any(|channel| channel.channel_id == kept) && !left.iter().any(setup::is_unfinished), "cut at {cut}");
        assert!(state.community_setups.journal().unwrap().running.is_none());
        // What was opened stays, with its gate and its role.
        let now = server_center::access_now(&state).await;
        for channel in left.iter().filter(|channel| !["Before", "News"].contains(&channel.name.as_str())) {
            assert!(now.min_roles.contains_key(&channel.channel_id) || now.listed_roles.contains_key(&channel.channel_id), "cut at {cut}: {}", channel.name);
        }
        if left.len() == 1 { assert!(now.roles.is_empty() && !now.wait_for_role, "cut at {cut}: roles are left"); }
        // And the server can be set up again when nothing is in the way.
        if now.roles.is_empty() {
            let input = ApplyInput { blueprint: blueprint(), digest: agreed(&state, people.owner).await };
            assert_eq!(apply(State(state.clone()), person(people.owner), Json(input)).await.unwrap().status(), StatusCode::OK, "cut at {cut}");
        }
        cut += 1;
    }
    assert!(cut > 15);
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
async fn half_built_with_several_roles_goes_on_and_opens_for_either() {
    let dir = tempfile::tempdir().unwrap();
    let (state, people) = start(dir.path()).await;
    let captain = state.wdb.create_user("captain", None, "a-password-hash").await.unwrap();
    let blueprint = setup::read(&several()).unwrap();
    let digest = match compare(&state, &blueprint).await.unwrap() { Ok(compared) => compared.digest, Err(problems) => panic!("{problems:?}") };
    LEFT.with(|left| left.set(Some(8)));
    let answer = apply(State(state.clone()), person(people.owner), Json(ApplyInput { blueprint: several(), digest })).await;
    LEFT.with(|left| left.set(None));
    assert!(answer.is_err(), "the cut left it unfinished");
    drop(state);

    let state = open(dir.path()).await;
    let answer = resume(State(state.clone()), person(people.owner)).await.unwrap();
    assert_eq!(answer.status(), StatusCode::OK);
    let now = server_center::access_now(&state).await;
    let id = |name: &str| now.roles.iter().find(|role| role.name == name).unwrap().id.clone();
    server_center::give_invited_role(&state, people.painter as i64, &id("Crew")).await.unwrap();
    server_center::give_invited_role(&state, captain as i64, &id("Captain")).await.unwrap();
    let names = |channels: Vec<wabidb::domain::Channel>| channels.into_iter().map(|channel| channel.name).collect::<BTreeSet<_>>();
    let crew_sees = names(crate::channel_access::discoverable_channels(&state, people.painter as i64).await.unwrap());
    for name in ["Hall", "Both", "Deck", "Talk", "Crew only"] { assert!(crew_sees.contains(name), "crew sees {name}: {crew_sees:?}"); }
    let captain_sees = names(crate::channel_access::discoverable_channels(&state, captain as i64).await.unwrap());
    for name in ["Hall", "Both", "Deck", "Talk"] { assert!(captain_sees.contains(name), "captain sees {name}: {captain_sees:?}"); }
    assert!(!captain_sees.contains("Crew only"));
    assert_eq!(names(crate::channel_access::discoverable_channels(&state, people.outsider as i64).await.unwrap()), BTreeSet::from(["Hall".to_owned()]));
}
