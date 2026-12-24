//! The owner's first-time set-up saves each rule through that rule's own
//! route. `fixtures/owner_setup_recipes.json` holds the exact body for each
//! choice and says which choices need the password; this sends every one of
//! them. `fixtures/server_rules_owner_strict.json` holds what the server does
//! for these rules when their file cannot be read: the set-up names it as the
//! stricter choice. After a change there:
//! `UPDATE_OWNER_STRICT=1 cargo test -p wabi-server --test owner_setup_recipes_contract strict`.
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;

use ai_space_server::Server;
use axum::http::StatusCode;
use serde_json::{json, Map, Value};

const STRICT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/server_rules_owner_strict.json");

fn table() -> Value {
    serde_json::from_str(include_str!("fixtures/owner_setup_recipes.json")).unwrap()
}

async fn rules(s: &Server) -> Map<String, Value> {
    let (status, list) = s.get("/admin/server-rules", &s.bearer(s.owner)).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    list["rules"].as_array().unwrap().iter().map(|row| (row["id"].as_str().unwrap().to_owned(), row.clone())).collect()
}

struct Step {
    rule: String,
    method: String,
    path: String,
    bodies: Map<String, Value>,
    with_password: Vec<String>,
}

fn steps() -> Vec<Step> {
    table()["steps"].as_array().unwrap().iter().map(|step| {
        let rule: String = step["ruleId"].as_str().unwrap().into();
        let (method, path) = match (step["policyKey"].as_str(), step["route"].as_object()) {
            (Some(key), None) => ("POST".into(), format!("/admin/policies/{key}")),
            (None, Some(route)) => (route["method"].as_str().unwrap().into(), route["path"].as_str().unwrap().into()),
            _ => panic!("{rule} needs a policyKey or a route, and not both"),
        };
        Step {
            rule,
            method,
            path,
            bodies: step["bodies"].as_object().unwrap().clone(),
            with_password: serde_json::from_value(step["stepupFor"].clone()).unwrap(),
        }
    }).collect()
}

impl Step {
    async fn save(&self, s: &Server, who: u64, choice: &str, password: bool) -> StatusCode {
        let stepup = password.then(|| s.stepup(0));
        s.call_stepped_up(&self.method, &self.path, &s.bearer(who), stepup.as_deref(), self.bodies[choice].clone()).await.0
    }

    async fn now(&self, s: &Server) -> Value {
        rules(s).await[&self.rule]["value"].clone()
    }
}

#[tokio::test]
async fn every_choice_is_saved_by_its_own_route_and_only_by_the_owner() {
    for step in steps() {
        for from in step.bodies.keys() {
            for to in step.bodies.keys().filter(|to| *to != from) {
                let what = format!("{}: {from} to {to}", step.rule);
                let s = Server::start().await;
                assert_eq!(step.save(&s, s.owner, from, true).await, StatusCode::OK, "{what}");
                assert_eq!(step.now(&s).await, json!(from), "{what}");

                assert_eq!(step.save(&s, s.admin, to, true).await, StatusCode::FORBIDDEN, "{what}");
                assert_eq!(step.now(&s).await, json!(from), "{what}: an admin changed it");

                let without = step.save(&s, s.owner, to, false).await;
                if step.with_password.contains(to) {
                    assert_eq!(without, StatusCode::UNAUTHORIZED, "{what}");
                    assert_eq!(step.now(&s).await, json!(from), "{what}: saved without the password");
                    assert_eq!(step.save(&s, s.owner, to, true).await, StatusCode::OK, "{what}");
                } else {
                    assert_eq!(without, StatusCode::OK, "{what}");
                }
                assert_eq!(step.now(&s).await, json!(to), "{what}");
            }
        }
    }
}

/// On a new server nothing is saved yet, which counts as a change for the
/// password question of one rule although the choice looks the same.
#[tokio::test]
async fn on_a_new_server_a_password_choice_is_not_saved_without_it() {
    for step in steps() {
        for choice in &step.with_password {
            let s = Server::start().await;
            assert_eq!(step.save(&s, s.owner, choice, false).await, StatusCode::UNAUTHORIZED, "{} {choice}", step.rule);
            assert!(!s.dir.path().join("admin_policies.json").exists(), "{}: something was saved", step.rule);
        }
    }
}

#[tokio::test]
async fn every_rule_has_a_step_or_a_reason_and_steps_are_the_owners_rules() {
    let s = Server::start().await;
    let rules = rules(&s).await;
    let table = table();
    let reasons = table["noStep"].as_object().unwrap();
    for step in steps() {
        let row = &rules[&step.rule];
        assert_eq!((&row["whoMayChange"], &row["youMayChange"]), (&json!("owner"), &json!(true)), "{}", step.rule);
        let mut values: Vec<&str> = row["values"].as_array().unwrap().iter().map(|value| value.as_str().unwrap()).collect();
        let mut choices: Vec<&str> = step.bodies.keys().map(String::as_str).collect();
        values.sort();
        choices.sort();
        assert_eq!(values, choices, "{}", step.rule);
        assert!(!reasons.contains_key(&step.rule), "{} has a step and a reason for none", step.rule);
    }
    let known: Vec<String> = steps().into_iter().map(|step| step.rule).chain(reasons.keys().cloned()).collect();
    let missing: Vec<_> = rules.keys().filter(|id| !known.contains(id)).collect();
    assert!(missing.is_empty(), "owner_setup_recipes.json has neither a step nor a reason for {missing:?}");
    let gone: Vec<_> = known.iter().filter(|id| !rules.contains_key(*id)).collect();
    assert!(gone.is_empty(), "no longer a rule: {gone:?}");
    assert!(reasons.values().all(|reason| reason.as_str().unwrap().len() > 15));
}

#[tokio::test]
async fn the_strict_side_is_what_the_server_does_without_its_file() {
    let mut strict = Map::new();
    for step in steps() {
        let s = Server::start().await;
        for file in ["admin_policies.json", "ai_spaces.json"] {
            std::fs::write(s.dir.path().join(file), "not json").unwrap();
        }
        let row = rules(&s).await.remove(&step.rule).unwrap();
        assert_eq!(row["state"], "unreadable", "{}", step.rule);
        assert!(row["values"].as_array().unwrap().contains(&row["value"]), "{}", step.rule);
        strict.insert(step.rule, row["value"].clone());
    }
    if std::env::var_os("UPDATE_OWNER_STRICT").is_some() {
        std::fs::write(STRICT, format!("{}\n", serde_json::to_string_pretty(&strict).unwrap())).unwrap();
    }
    let saved: Value = serde_json::from_slice(&std::fs::read(STRICT).expect("run with UPDATE_OWNER_STRICT=1")).unwrap();
    assert_eq!(json!(strict), saved);
}
