//! What blocks what, what was agreed, and the catch-up of a Project.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use guardrail_world::{world, World};
use serde_json::{json, Value};

async fn card(w: &World, who: &str, title: &str, more: Value) -> String {
    let mut body = json!({"operationId": uuid::Uuid::new_v4(), "title": title, "status": "todo", "priority": "medium"});
    for (key, value) in more.as_object().unwrap() {
        body[key] = value.clone();
    }
    let (status, card) = w.call(Method::POST, &format!("/projects/{}/tasks", w.project), who, body).await;
    assert_eq!(status, 200, "{card}");
    card["taskId"].as_str().unwrap().to_owned()
}
async fn read(w: &World, who: &str, id: &str) -> Value {
    let (status, card) = w.call(Method::GET, &format!("/projects/{}/tasks/{id}", w.project), who, Value::Null).await;
    assert_eq!(status, 200, "{card}");
    card
}
async fn change(w: &World, who: &str, id: &str, change: Value) -> (u16, Value) {
    let now = json!(w.state.wdb.get_project_task(&w.project, id).unwrap().unwrap());
    let mut body = json!({"expectedRevision": now["revision"], "title": now["title"], "status": now["status"], "priority": now["priority"], "assigneeUserId": now["assigneeUserId"]});
    for (key, value) in change.as_object().unwrap() {
        body[key] = value.clone();
    }
    w.call(Method::PUT, &format!("/projects/{}/tasks/{id}", w.project), who, body).await
}
async fn claim(w: &World, who: &str, id: &str) -> (u16, Value) {
    let revision = w.state.wdb.get_project_task(&w.project, id).unwrap().unwrap().revision;
    w.call(Method::POST, &format!("/projects/{}/tasks/{id}/claim", w.project), who, json!({"expectedRevision": revision})).await
}
async fn decide(w: &World, who: &str, more: Value) -> (u16, Value) {
    let mut body = json!({"operationId": uuid::Uuid::new_v4(), "question": "Which beans?", "answer": "Runner beans", "reason": "They climb"});
    for (key, value) in more.as_object().unwrap() {
        body[key] = value.clone();
    }
    w.call(Method::POST, &format!("/projects/{}/decisions", w.project), who, body).await
}
async fn review(w: &World, who: &str, row: &Value, approve: bool) -> (u16, Value) {
    let path = format!("/projects/{}/decisions/{}/review", w.project, row["decisionId"].as_str().unwrap());
    w.call(Method::POST, &path, who, json!({"expectedRevision": row["revision"], "approve": approve, "note": "Fine"})).await
}
async fn decisions(w: &World, who: &str) -> Vec<Value> {
    let (status, all) = w.call(Method::GET, &format!("/projects/{}/decisions", w.project), who, Value::Null).await;
    assert_eq!(status, 200, "{all}");
    all["decisions"].as_array().unwrap().clone()
}
async fn briefing(w: &World, who: &str, since: i64) -> Value {
    let (status, all) = w.call(Method::GET, &format!("/projects/{}/briefing?sinceMicros={since}", w.project), who, Value::Null).await;
    assert_eq!(status, 200, "{all}");
    all
}
fn titles(part: &Value) -> Vec<&str> {
    part["items"].as_array().unwrap().iter().map(|row| row["title"].as_str().unwrap()).collect()
}
fn question(words: &str) -> Value {
    json!({"question": words, "fallback": "Sow nothing", "deadlineMillis": null})
}

#[tokio::test]
async fn a_card_waits_for_others_and_an_ai_does_not_start_it_too_early() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let hana = w.person(w.hana);
    let dig = card(&w, &hana, "Dig", json!({})).await;
    let plant = card(&w, &hana, "Plant", json!({"waitsOnTaskIds": [dig, dig]})).await;
    let water = card(&w, &hana, "Water", json!({"waitsOnTaskIds": [plant]})).await;
    let now = read(&w, &hana, &plant).await;
    assert_eq!((&now["waitsOnTaskIds"], &now["stillWaitingOn"], &now["waitedForBy"]), (&json!([dig]), &json!([dig]), &json!([water])));

    // No circles, no card of another Project, not itself.
    for (id, waits) in [(&dig, json!([water])), (&dig, json!([dig])), (&dig, json!(["task_none"]))] {
        assert_eq!(change(&w, &hana, id, json!({"waitsOnTaskIds": waits})).await.0, 400, "{waits}");
    }
    assert_eq!(read(&w, &hana, &dig).await["revision"], 1);

    // An AI cannot begin it, in either way, nor take the link off. It can add one.
    let (status, why) = claim(&w, &bot.key, &plant).await;
    assert!(status == 403 && why.to_string().contains(&dig), "{status} {why}");
    assert_eq!(change(&w, &bot.key, &plant, json!({"status": "in_progress"})).await.0, 403);
    assert_eq!(change(&w, &bot.key, &plant, json!({"waitsOnTaskIds": []})).await.0, 403);
    let weed = card(&w, &bot.key, "Weed", json!({})).await;
    assert_eq!(change(&w, &bot.key, &plant, json!({"waitsOnTaskIds": [dig, weed]})).await.0, 200);
    // An edit that does not speak of it keeps it.
    assert_eq!(change(&w, &bot.key, &plant, json!({"notes": "Seeds are here"})).await.0, 200);
    assert_eq!(read(&w, &hana, &plant).await["waitsOnTaskIds"], json!([dig, weed]));

    // A person may begin early. Once all is closed, so may the AI.
    assert_eq!(claim(&w, &hana, &water).await.0, 200);
    for id in [&dig, &weed] {
        assert_eq!(change(&w, &hana, id, json!({"status": "done"})).await.0, 200);
    }
    assert_eq!(read(&w, &hana, &plant).await["stillWaitingOn"], json!([]));
    assert_eq!(claim(&w, &bot.key, &plant).await.0, 200);
    let w = w.restart().await;
    assert_eq!(read(&w, &w.person(w.hana), &plant).await["waitsOnTaskIds"], json!([dig, weed]));
}

#[tokio::test]
async fn an_ai_suggests_and_only_a_person_agrees() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let guest = w.as_guest(w.guest("visitor", &w.project).await);
    let plant = card(&w, &hana, "Plant", json!({"decision": question("Which beans?")})).await;

    assert_eq!(decide(&w, &bot.key, json!({"approve": true})).await.0, 403);
    assert_eq!(decide(&w, &guest, json!({"approve": true})).await.0, 403);
    let (status, idea) = decide(&w, &bot.key, json!({"taskId": plant})).await;
    assert_eq!((status, &idea["state"], &idea["suggestedByAi"], &idea["decidedByUserId"]), (200, &json!("suggested"), &json!(true), &Value::Null));
    assert_eq!(read(&w, &hana, &plant).await["decision"]["question"], "Which beans?", "an idea settles nothing");
    assert_eq!(review(&w, &bot.key, &idea, true).await.0, 403);
    assert_eq!(review(&w, &bot.key, &idea, false).await.0, 403);
    assert_eq!(review(&w, &guest, &idea, true).await.0, 403);

    // Agreeing settles the card in the same step. A second answer comes too late.
    let (status, agreed) = review(&w, &hana, &idea, true).await;
    assert_eq!((status, &agreed["state"], &agreed["decidedByUserId"], &agreed["decidedNote"]), (200, &json!("approved"), &json!(w.hana), &json!("Fine")));
    assert_eq!(read(&w, &hana, &plant).await["decision"], Value::Null);
    assert_eq!(review(&w, &milo, &idea, false).await.0, 409);
    assert_eq!(w.log(bot.id).await.iter().filter(|line| line["event"] == "decision_suggested" && line["targetId"] == idea["decisionId"]).count(), 1);

    // A newer decision takes its place, and both stay readable.
    let (_, newer) = decide(&w, &bot.key, json!({"answer": "Broad beans", "replacesDecisionId": agreed["decisionId"]})).await;
    let (_, rival) = decide(&w, &milo, json!({"answer": "No beans", "replacesDecisionId": agreed["decisionId"]})).await;
    assert_eq!(review(&w, &milo, &newer, true).await.0, 200);
    assert_eq!(review(&w, &milo, &rival, true).await.0, 409, "what it would replace no longer holds");
    assert_eq!(review(&w, &milo, &rival, false).await.0, 200);
    let w = w.restart().await;
    let all = decisions(&w, &w.person(w.hana)).await;
    let state = |answer: &str| all.iter().find(|row| row["answer"] == answer).unwrap()["state"].clone();
    assert_eq!([state("Runner beans"), state("Broad beans"), state("No beans")], ["replaced", "approved", "declined"]);
}

#[tokio::test]
async fn a_person_answers_the_question_on_a_card_once() {
    let w = world().await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let plant = card(&w, &hana, "Plant", json!({"decision": question("Which beans?")})).await;
    let operation = uuid::Uuid::new_v4();
    let answer = json!({"operationId": operation, "taskId": plant, "approve": true, "answersCard": true});
    let (status, first) = decide(&w, &hana, answer.clone()).await;
    assert_eq!((status, &first["state"]), (200, &json!("approved")), "{first}");
    assert_eq!(read(&w, &hana, &plant).await["decision"], Value::Null);
    assert_eq!(decide(&w, &hana, answer).await.1, first, "the same request again");
    assert_eq!(decide(&w, &milo, json!({"taskId": plant, "approve": true, "answersCard": true})).await.0, 409);
    assert_eq!(decide(&w, &hana, json!({"operationId": operation, "answer": "Other"})).await.0, 409);
    assert_eq!(decisions(&w, &hana).await.len(), 1);
    // A question that changed meanwhile is not answered by an answer to the old one.
    assert_eq!(change(&w, &hana, &plant, json!({"decision": question("Which peas?")})).await.0, 200);
    assert_eq!(decide(&w, &hana, json!({"taskId": plant, "approve": true, "answersCard": true})).await.0, 409);
    assert_eq!(read(&w, &hana, &plant).await["decision"]["question"], "Which peas?");
    for bad in [json!({"question": " "}), json!({"answer": ""}), json!({"reason": "x".repeat(2001)}), json!({"taskId": "task_none"}), json!({"replacesDecisionId": "decision_none"}), json!({"operationId": "x"})] {
        assert_eq!(decide(&w, &hana, bad.clone()).await.0, 400, "{bad}");
    }
}

#[tokio::test]
async fn a_catch_up_tells_what_moved_and_nothing_of_another_room() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let hana = w.person(w.hana);
    let dig = card(&w, &hana, "Dig", json!({"humanEstimateMinutes": 90})).await;
    let plant = card(&w, &hana, "Plant", json!({"waitsOnTaskIds": [dig], "decision": question("Which beans?")})).await;
    let since = briefing(&w, &hana, 0).await["asOfMicros"].as_i64().unwrap();
    assert_eq!(briefing(&w, &hana, since).await["changes"]["total"], 0);

    assert_eq!(change(&w, &hana, &dig, json!({"status": "done"})).await.0, 200);
    let (_, idea) = decide(&w, &bot.key, json!({"question": "Paths?", "answer": "Gravel"})).await;
    let secret = json!({"operationId": uuid::Uuid::new_v4(), "title": "SECRET", "status": "todo", "priority": "urgent", "decision": question("SECRET?")});
    assert_eq!(w.call(Method::POST, &format!("/projects/{}/tasks", w.other), &hana, secret).await.0, 200);
    let path = format!("/wiki/{}/pages", w.project);
    assert_eq!(w.call(Method::POST, &path, &hana, json!({"title": "Soil", "body": "Clay"})).await.0, 200);
    let path = format!("/forum/{}/threads", w.project);
    assert_eq!(w.call(Method::POST, &path, &hana, json!({"title": "Soup night", "body": "Onions"})).await.0, 200);

    for who in [&hana, &bot.key] {
        let all = briefing(&w, who, since).await;
        assert_eq!(all["changes"]["items"][0]["news"], json!(["finished"]));
        assert_eq!((titles(&all["changes"]), titles(&all["questions"])), (vec!["Dig"], vec!["Plant"]));
        assert_eq!(all["suggestions"]["items"][0]["decisionId"], idea["decisionId"]);
        assert_eq!((titles(&all["pages"]), titles(&all["threads"])), (vec!["Soil"], vec!["Soup night"]));
        assert_eq!((&all["ready"]["total"], &all["heldUp"]["needADecision"], &all["blocked"]["total"]), (&json!(0), &json!(1), &json!(0)));
        let words = all.to_string();
        assert!(!words.contains("SECRET") && !words.contains("humanEstimate"), "{words}");
    }
    let (_, agreed) = review(&w, &hana, &idea, true).await;
    assert_eq!(briefing(&w, &hana, since).await["decided"]["items"][0]["decisionId"], agreed["decisionId"]);

    // Who cannot open the Project gets nothing of it.
    let milo = w.person(w.milo);
    for path in ["briefing", "decisions"] {
        assert_ne!(w.call(Method::GET, &format!("/projects/{}/{path}", w.other), &milo, Value::Null).await.0, 200);
        assert_ne!(w.call(Method::GET, &format!("/projects/{}/{path}", w.other), &bot.key, Value::Null).await.0, 200);
    }
    let sneaky = json!({"operationId": uuid::Uuid::new_v4(), "question": "Q", "answer": "A"});
    assert_ne!(w.call(Method::POST, &format!("/projects/{}/decisions", w.other), &milo, sneaky).await.0, 200);
    let _ = plant;
}

#[tokio::test]
async fn what_people_wrote_while_the_room_was_theirs_alone_stays_hidden_from_an_ai() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let hana = w.person(w.hana);
    let space = |mode: &'static str| {
        let (w, owner, path) = (&w, w.person(w.owner), format!("/server-center/ai-spaces/{}", w.project));
        async move { w.call(Method::PUT, &path, &owner, json!({"mode": mode})).await }
    };
    let (status, said) = space("human").await;
    assert_eq!(status, 200, "{said}");
    assert_eq!(decide(&w, &hana, json!({"question": "BEFORE", "approve": true})).await.0, 200);
    assert_eq!(w.call(Method::POST, &format!("/forum/{}/threads", w.project), &hana, json!({"title": "BEFORE", "body": "x"})).await.0, 200);
    assert_eq!(w.call(Method::POST, &format!("/wiki/{}/pages", w.project), &hana, json!({"title": "BEFORE", "body": "x"})).await.0, 200);
    for path in ["briefing", "decisions"] {
        assert_ne!(w.call(Method::GET, &format!("/projects/{}/{path}", w.project), &bot.key, Value::Null).await.0, 200);
    }
    assert_eq!(space("ai").await.0, 200);
    assert_eq!(decide(&w, &hana, json!({"question": "AFTER", "approve": true})).await.0, 200);
    let (all, listed) = (briefing(&w, &bot.key, 0).await, decisions(&w, &bot.key).await);
    let seen = format!("{all}{}", json!(listed));
    assert!(seen.contains("AFTER") && !seen.contains("BEFORE"), "{seen}");
    assert_eq!(decisions(&w, &hana).await.len(), 2);
    assert_eq!(briefing(&w, &hana, 0).await["threads"]["total"], 1);
}
