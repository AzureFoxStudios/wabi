//! Who is sent the Lore role settings when they change, and what the role
//! catalogue says about them. As on GitHub, a project's access settings are
//! shown to the people who manage it.
#[path = "fixtures/room_news_server.rs"]
mod room_news_server;

use room_news_server::{Client, Listeners, Server};
use serde_json::{json, Value};

const MANAGERS: [&str; 2] = ["owner", "admin"];
const REGISTERED: [&str; 5] = ["moderator", "holder", "member", "bot", "ai"];

/// Everything the Lore roles made the server send, in the order it came. The
/// list of rooms is the round trip here: the catalogue is one of the events.
async fn heard(all: &mut Listeners, name: &str) -> Vec<Value> {
    let client = all.of(name);
    client.emit("get-emojis", json!(null)).await;
    client.event("emojis-list").await;
    std::mem::take(&mut client.events).into_iter()
        .filter(|event| event[0].as_str().unwrap().starts_with("lore-roles") || event[0] == "role-definitions-updated").collect()
}

fn named<'a>(events: &'a [Value], name: &str) -> Vec<&'a Value> {
    events.iter().filter(|event| event[0] == name).map(|event| &event[1]).collect()
}

fn assert_no_settings(catalog: &Value, who: &str) {
    assert!(catalog.get("defaultPolicy").is_none(), "{who}: {catalog}");
    assert!(catalog["roles"].as_array().unwrap().iter().all(|role| role.get("capabilities").is_none()), "{who}: {catalog}");
}

#[tokio::test]
async fn lore_role_changes_send_settings_to_managers_and_only_a_signal_to_others() {
    let s = Server::start().await;
    let mut all = s.listen().await;
    for (event, payload, names_change) in [
        ("lore-roles-upsert", json!({"id": "reviewer", "name": "Reviewer", "capabilities": ["lore.approve"]}), true),
        ("lore-roles-upsert", json!({"id": "reviewer", "name": "Reviewer", "capabilities": ["lore.lock"]}), false),
        ("lore-roles-set-default", json!({"policy": "open"}), false),
        ("lore-roles-set-guest-files", json!({"allowed": true}), false),
        ("lore-roles-delete", json!({"id": "reviewer"}), true),
    ] {
        all.of("owner").emit(event, payload).await;
        let own = all.of("owner").event("lore-roles-updated").await;
        assert_eq!(own, s.state.lore_roles.snapshot(), "{event}");
        for name in MANAGERS {
            let events = heard(&mut all, name).await;
            if name != "owner" {
                assert_eq!(named(&events, "lore-roles-updated"), [&own], "{event}: {name}");
            }
            assert!(named(&events, "lore-roles-changed").is_empty(), "{event}: {name}");
            let catalog = named(&events, "role-definitions-updated");
            assert_eq!(catalog.len(), 1, "{event}: {name}");
            assert_eq!(catalog[0]["defaultPolicy"], own["defaultPolicy"]);
        }
        for name in REGISTERED {
            let events = heard(&mut all, name).await;
            assert!(named(&events, "lore-roles-updated").is_empty(), "{event}: {name} was sent the settings");
            assert_eq!(named(&events, "lore-roles-changed"), [&json!({})], "{event}: {name}");
            for catalog in named(&events, "role-definitions-updated") {
                assert_no_settings(catalog, name);
            }
        }
        // A guest is told nothing, but still gets the name of a new badge.
        let events = heard(&mut all, "guest").await;
        assert_eq!(events.len(), usize::from(names_change), "{event}: the guest heard {events:?}");
        for event in &events {
            assert_eq!(event[0], "role-definitions-updated");
            assert_no_settings(&event[1], "guest");
        }
    }
}

#[tokio::test]
async fn role_catalog_carries_lore_settings_only_for_managers() {
    let s = Server::start().await;
    // Another server in the same process must not lend its roles to this one.
    let other = Server::start().await;
    let probe = json!({"id": "t9-probe", "name": "Probe", "capabilities": ["lore.lock"]});
    let mut owner = s.connect(s.owner).await;
    owner.emit("lore-roles-upsert", probe).await;
    owner.event("lore-roles-updated").await;
    let probe_in = |catalog: &Value| catalog["roles"].as_array().unwrap().iter().find(|role| role["roleName"] == "t9-probe").cloned();

    async fn catalog(client: &mut Client) -> Value {
        client.events.retain(|event| event[0] != "role-definitions-updated");
        client.emit("get-role-definitions", json!(null)).await;
        client.event("role-definitions-updated").await
    }
    for (user, full) in [(s.owner, true), (s.admin, true), (s.moderator, false), (s.member, false), (s.guest, false), (s.bot, false)] {
        let (mut client, init) = s.connect_with_init(user).await;
        let asked = catalog(&mut client).await;
        assert_eq!(init["roleDefinitions"], asked["roles"], "{user}");
        let role = probe_in(&asked).unwrap_or_else(|| panic!("{user}: {asked}"));
        assert_eq!(role["displayName"], "Probe");
        if full {
            assert_eq!(role["capabilities"], json!(["lore.lock"]), "{user}");
            assert!(asked["defaultPolicy"].is_string(), "{user}");
        } else {
            assert_no_settings(&asked, &user.to_string());
        }
    }
    let mut elsewhere = other.connect(other.owner).await;
    assert!(probe_in(&catalog(&mut elsewhere).await).is_none(), "a role of another server");
}
