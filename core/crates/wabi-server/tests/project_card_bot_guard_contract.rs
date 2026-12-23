//! An AI account works on cards without overruling people.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use guardrail_world::{world, World};
use serde_json::{json, Value};

const DECISION: &str = "cannot change or clear one";
const HELD: &str = "send the current assignee";

fn task(w: &World, id: &str) -> Value {
    json!(w.state.wdb.get_project_task(&w.project, id).unwrap().unwrap())
}

async fn new_card(w: &World, who: &str, more: Value) -> String {
    let mut body = json!({"operationId": uuid::Uuid::new_v4(), "title": "Pond", "status": "todo", "priority": "medium"});
    for (key, value) in more.as_object().unwrap() {
        body[key] = value.clone();
    }
    let (status, card) = w.call(Method::POST, &format!("/projects/{}/tasks", w.project), who, body).await;
    assert_eq!(status, 200, "{card}");
    card["taskId"].as_str().unwrap().to_owned()
}

fn edit(w: &World, id: &str, change: Value) -> Value {
    let mut body = json!({"expectedRevision": task(w, id)["revision"], "title": "Pond", "status": "todo", "priority": "medium"});
    for (key, value) in change.as_object().unwrap() {
        body[key] = value.clone();
    }
    body
}

async fn put(w: &World, who: &str, id: &str, change: Value) -> (u16, Value) {
    w.call(Method::PUT, &format!("/projects/{}/tasks/{id}", w.project), who, edit(w, id, change)).await
}

fn question(words: &str) -> Value {
    json!({"question": words, "fallback": "", "deadlineMillis": null})
}

#[tokio::test]
async fn an_ai_account_cannot_clear_a_decision_or_take_a_held_card() {
    let w = world().await;
    let (bot, other) = (w.bot("ai", &[&w.project]).await, w.bot("ai2", &[&w.project]).await);
    let hana = w.person(w.hana);
    let id = new_card(&w, &hana, json!({"assigneeUserId": w.hana, "decision": question("Fish?")})).await;
    let before = task(&w, &id);
    let refused = [
        (json!({"assigneeUserId": bot.id}), HELD),
        (json!({"assigneeUserId": w.milo}), HELD),
        (json!({"assigneeUserId": other.id}), HELD),
        (json!({"notes": "Only a note"}), HELD),
        (json!({"assigneeUserId": w.hana, "decision": null}), DECISION),
        (json!({"assigneeUserId": w.hana, "decision": question("Frogs?")}), DECISION),
        (json!({"assigneeUserId": w.hana, "decision": {"question": "Fish?", "fallback": "Yes", "deadlineMillis": null}}), DECISION),
    ];
    for (change, words) in &refused {
        let (status, why) = put(&w, &bot.key, &id, change.clone()).await;
        assert!(status == 403 && why.to_string().contains(words), "{change} {status} {why}");
        assert_eq!(task(&w, &id), before);
    }
    let (status, _) = w.call(Method::POST, &format!("/projects/{}/tasks/{id}/claim", w.project), &bot.key, json!({"expectedRevision": 1})).await;
    assert_eq!(status, 409);
    // It may work on the card while leaving both alone.
    for change in [json!({"assigneeUserId": w.hana, "notes": "Dug"}), json!({"assigneeUserId": w.hana, "decision": question("Fish?")})] {
        assert_eq!(put(&w, &bot.key, &id, change).await.0, 200);
    }
    assert_eq!((&task(&w, &id)["assigneeUserId"], &task(&w, &id)["decision"]["question"]), (&json!(w.hana), &json!("Fish?")));
    // An old copy of the card, and one that is not there.
    let mut stale = edit(&w, &id, json!({"assigneeUserId": bot.id}));
    stale["expectedRevision"] = json!(1);
    assert_eq!(w.call(Method::PUT, &format!("/projects/{}/tasks/{id}", w.project), &bot.key, stale.clone()).await.0, 409);
    assert_eq!(w.call(Method::PUT, &format!("/projects/{}/tasks/task_none", w.project), &bot.key, stale).await.0, 404);
    // People do all of it.
    for (change, _) in &refused {
        assert_eq!(put(&w, &w.person(w.milo), &id, change.clone()).await.0, 200, "{change}");
    }

    // What an AI may: ask for a decision, take a free card, let go of its own.
    let free = new_card(&w, &hana, json!({})).await;
    assert_eq!(put(&w, &bot.key, &free, json!({"decision": question("Reeds?")})).await.0, 200);
    assert_eq!(put(&w, &bot.key, &free, json!({"decision": null})).await.0, 403, "also not its own question");
    let claim = json!({"expectedRevision": task(&w, &free)["revision"]});
    assert_eq!(w.call(Method::POST, &format!("/projects/{}/tasks/{free}/claim", w.project), &bot.key, claim).await.0, 200);
    assert_eq!(put(&w, &other.key, &free, json!({"assigneeUserId": other.id})).await.0, 403, "nor from another AI");
    assert_eq!(put(&w, &bot.key, &free, json!({"assigneeUserId": null})).await.0, 200);
}

/// The same through a run of the Project Assistant.
#[tokio::test]
async fn an_assistant_step_is_held_to_the_same() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let id = new_card(&w, &w.person(w.hana), json!({"assigneeUserId": w.hana, "decision": question("Fish?")})).await;
    let before = task(&w, &id);
    for (change, words) in [(json!({"assigneeUserId": bot.id}), HELD), (json!({"notes": "x"}), HELD), (json!({"assigneeUserId": w.hana, "decision": null}), DECISION)] {
        let run = w.asked(w.milo, &bot, json!({})).await;
        assert_eq!(w.claim(&bot, &run, None).await.0, 200);
        let mut arguments = edit(&w, &id, change);
        arguments["taskId"] = json!(id);
        let (status, now) = w.step(&bot, &run, "update_card", arguments).await;
        assert_eq!((status, &now["status"]), (200, &json!("failed")));
        assert!(now["steps"][0]["result"]["error"].as_str().unwrap().contains(words), "{now}");
        assert_eq!(task(&w, &id), before);
    }
    let run = w.asked(w.milo, &bot, json!({})).await;
    assert_eq!(w.claim(&bot, &run, None).await.0, 200);
    let mut arguments = edit(&w, &id, json!({"assigneeUserId": w.hana, "notes": "Dug"}));
    arguments["taskId"] = json!(id);
    assert_eq!(w.step(&bot, &run, "update_card", arguments).await.1["status"], "running");
    assert_eq!(task(&w, &id)["notes"], "Dug");
    assert!(w.log(bot.id).await.iter().filter(|line| line["event"] == "card_edited").count() == 1, "a rejected step is no write");
}

/// Finished, scrapped or in the archive, a card leaves the board. A card that a
/// person holds, or that waits for a decision, is closed by people.
#[tokio::test]
async fn an_ai_account_does_not_close_a_card_that_is_not_its_own_or_waits_for_a_decision() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let hana = w.person(w.hana);
    let held = new_card(&w, &hana, json!({"assigneeUserId": w.hana})).await;
    let asking = new_card(&w, &hana, json!({"assigneeUserId": bot.id, "decision": question("Fish?")})).await;
    for status in ["done", "scrapped", "archived"] {
        for (card, holder) in [(&held, w.hana), (&asking, bot.id)] {
            let (code, why) = put(&w, &bot.key, card, json!({"status": status, "assigneeUserId": holder})).await;
            assert!(code == 403 && why.to_string().contains("cannot finish"), "{status} {code} {why}");
        }
    }
    assert_eq!(put(&w, &bot.key, &held, json!({"status": "in_progress", "assigneeUserId": w.hana})).await.0, 200);
    let own = new_card(&w, &hana, json!({"assigneeUserId": bot.id})).await;
    assert_eq!(put(&w, &bot.key, &own, json!({"status": "done", "assigneeUserId": bot.id})).await.0, 200);
    assert_eq!(put(&w, &hana, &asking, json!({"status": "done", "assigneeUserId": bot.id})).await.0, 200);
    // A finished card stays open to a note of an AI.
    assert_eq!(put(&w, &hana, &held, json!({"status": "done", "assigneeUserId": w.hana})).await.0, 200);
    assert_eq!(put(&w, &bot.key, &held, json!({"status": "done", "assigneeUserId": w.hana, "notes": "Dug"})).await.0, 200);
}
