//! What blocks what, what was agreed, what waits for a look, who is at work, and the
//! catch-up of a Project.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use guardrail_world::{world, World};
use serde_json::{json, Value};
use wabidb::engine::wabi_store::WabiStore;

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
async fn a_page_that_has_the_cards_already_gets_only_those_that_changed() {
    async fn list(w: &World, who: &str, since: Option<i64>) -> Value {
        let query = since.map(|since| format!("?changedSince={since}")).unwrap_or_default();
        let (status, all) = w.call(Method::GET, &format!("/projects/{}/tasks{query}", w.project), who, Value::Null).await;
        assert_eq!(status, 200, "{all}");
        all
    }
    let newest = |all: &Value| all["tasks"].as_array().unwrap().iter().map(|card| card["updatedAtMicros"].as_i64().unwrap()).max().unwrap();
    let ids = |all: &Value| all["tasks"].as_array().unwrap().iter().map(|card| card["taskId"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let w = world().await;
    let hana = w.person(w.hana);
    let dig = card(&w, &hana, "Dig", json!({})).await;
    let plant = card(&w, &hana, "Plant", json!({"waitsOnTaskIds": [dig], "humanEstimateMinutes": 30})).await;
    let first = list(&w, &hana, None).await;
    assert!(first.get("onlyChanged").is_none(), "without the question everybody gets all of them, as ever");

    let nothing = list(&w, &hana, Some(newest(&first))).await;
    let times = |all: &Value| all["tasks"].as_array().unwrap().iter().map(|card| card["updatedAtMicros"].as_i64().unwrap() % 1_000_000_000).sum::<i64>();
    assert_eq!(nothing, json!({"onlyChanged": true, "tasks": [], "revisions": 2, "times": times(&first)}));

    assert_eq!(change(&w, &hana, &dig, json!({"status": "done"})).await.0, 200);
    let weed = card(&w, &hana, "Weed", json!({})).await;
    let since = list(&w, &hana, Some(newest(&first))).await;
    assert_eq!((ids(&since), &since["revisions"]), (vec![dig.clone(), weed], &json!(4)));
    // The same card, to the letter, as in the whole list.
    let whole = list(&w, &hana, None).await;
    assert_eq!(since["tasks"][0], whole["tasks"][0]);
    assert_eq!(since["times"], times(&whole));

    // An AI gets no estimate this way either, and a stranger nothing at all.
    let bot = w.bot("ai", &[&w.project]).await;
    let all = list(&w, &bot.key, Some(0)).await;
    assert_eq!((ids(&all).len(), ids(&all).contains(&plant)), (3, true));
    assert!(!all.to_string().contains("humanEstimateMinutes"), "{all}");
    let outside = w.bot("elsewhere", &[]).await;
    let (status, _) = w.call(Method::GET, &format!("/projects/{}/tasks?changedSince=0", w.project), &outside.key, Value::Null).await;
    assert_ne!(status, 200);
}

#[tokio::test]
async fn a_board_can_ask_for_finished_cards_without_their_texts_and_nothing_gets_lost_that_way() {
    let w = world().await;
    let hana = w.person(w.hana);
    let steps = json!([{"id": "a", "title": "Spade", "done": true}, {"id": "b", "title": "Rake", "done": false}]);
    let texts = json!({"description": format!("Dig  it\nover. {}", "ä".repeat(200)), "notes": "Mind the roots", "checklist": steps});
    let dig = card(&w, &hana, "Dig", texts.clone()).await;
    let plant = card(&w, &hana, "Plant", texts.clone()).await;
    let bare = card(&w, &hana, "Bare", json!({"status": "scrapped"})).await;
    assert_eq!(change(&w, &hana, &dig, json!({"status": "done"})).await.0, 200);

    let list = |query: &'static str| {
        let (w, hana) = (&w, &hana);
        async move { w.call(Method::GET, &format!("/projects/{}/tasks{query}", w.project), hana, Value::Null).await.1["tasks"].as_array().unwrap().clone() }
    };
    let (whole, light) = (list("").await, list("?texts=open").await);
    assert_eq!(whole.len(), 3);
    for (card, light) in whole.iter().zip(&light) {
        let mut card = card.clone();
        assert!(card.get("short").is_none() && card.get("notes").is_some(), "without the question everybody gets all of it: {card}");
        if card["taskId"] != plant.as_str() {
            for text in ["description", "notes", "checklist"] { card.as_object_mut().unwrap().remove(text); }
            let start = format!("Dig it over. {}", "ä".repeat(107));
            card["short"] = if card["taskId"] == bare.as_str() { json!({"start": "", "steps": 0, "ticked": 0}) } else { json!({"start": start, "steps": 2, "ticked": 1}) };
        }
        assert_eq!(&card, light);
    }

    // Moved by somebody who has no more than that, and claimed after it: the texts are all still there.
    assert_eq!(change(&w, &hana, &dig, json!({"status": "todo"})).await.0, 200);
    assert_eq!(claim(&w, &hana, &dig).await.0, 200);
    let now = read(&w, &hana, &dig).await;
    assert_eq!((&now["description"], &now["notes"], &now["checklist"]), (&texts["description"], &texts["notes"], &texts["checklist"]));
    // Who says that it is empty now means it.
    assert_eq!(change(&w, &hana, &dig, json!({"description": ""})).await.1["description"], "");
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
async fn catch_up_puts_your_own_cards_first_where_the_list_is_cut_off() {
    let w = world().await;
    let hana = w.person(w.hana);
    for (status, list) in [("in_progress", "inProgress"), ("todo", "blocked")] {
        let more = |holder: u64, priority: &str| json!({"status": status, "priority": priority, "assigneeUserId": holder, "blockedReason": if status == "todo" { json!("Rain") } else { Value::Null }});
        card(&w, &hana, "Hana's", more(w.hana, "low")).await;
        for number in 0..51 {
            card(&w, &hana, &format!("Milo's {number}"), more(w.milo, "high")).await;
        }
        let all = briefing(&w, &hana, 0).await;
        assert_eq!((titles(&all[list])[0], &all[list]["total"]), ("Hana's", &json!(52)), "{list}");
        assert!(!titles(&briefing(&w, &w.person(w.milo), 0).await[list]).contains(&"Hana's"), "{list}");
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
    for path in ["briefing", "decisions", "reviews", "workroom", "automations"] {
        assert_ne!(w.call(Method::GET, &format!("/projects/{}/{path}", w.other), &milo, Value::Null).await.0, 200);
        assert_ne!(w.call(Method::GET, &format!("/projects/{}/{path}", w.other), &bot.key, Value::Null).await.0, 200);
    }
    let sneaky = json!({"operationId": uuid::Uuid::new_v4(), "question": "Q", "answer": "A"});
    assert_ne!(w.call(Method::POST, &format!("/projects/{}/decisions", w.other), &milo, sneaky).await.0, 200);
    let _ = plant;
}

async fn ask_review(w: &World, who: &str, more: Value) -> (u16, Value) {
    let mut body = json!({"operationId": uuid::Uuid::new_v4(), "title": "Shed plan", "kind": "artwork", "summary": "Smaller", "items": [
        {"label": "Old", "role": "before", "link": "/uploads/old.png"}, {"label": "New", "role": "after", "link": "https://example.org/new.png"}],
        "checks": [{"name": "Measured", "result": "passed"}, {"name": "Rain", "result": "not_run", "note": "No rain yet"}]});
    for (key, value) in more.as_object().unwrap() {
        body[key] = value.clone();
    }
    w.call(Method::POST, &format!("/projects/{}/reviews", w.project), who, body).await
}
async fn say(w: &World, who: &str, row: &Value, verdict: &str, note: &str) -> (u16, Value) {
    let path = format!("/projects/{}/reviews/{}/verdicts", w.project, row["reviewId"].as_str().unwrap());
    w.call(Method::POST, &path, who, json!({"expectedRevision": row["revision"], "verdict": verdict, "note": note})).await
}
async fn again(w: &World, who: &str, row: &Value) -> (u16, Value) {
    let path = format!("/projects/{}/reviews/{}", w.project, row["reviewId"].as_str().unwrap());
    let body = json!({"expectedRevision": row["revision"], "title": row["title"], "kind": row["kind"], "summary": "Now with a door", "items": row["items"], "checks": []});
    w.call(Method::PUT, &path, who, body).await
}
async fn withdraw(w: &World, who: &str, row: &Value) -> (u16, Value) {
    let path = format!("/projects/{}/reviews/{}/withdraw", w.project, row["reviewId"].as_str().unwrap());
    w.call(Method::POST, &path, who, json!({"expectedRevision": row["revision"]})).await
}

#[tokio::test]
async fn an_ai_brings_work_and_advises_and_only_a_person_approves() {
    let w = world().await;
    let (maker, helper) = (w.bot("maker", &[&w.project]).await, w.bot("helper", &[&w.project]).await);
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let guest = w.as_guest(w.guest("visitor", &w.project).await);

    let (status, row) = ask_review(&w, &maker.key, json!({})).await;
    assert_eq!((status, &row["state"], &row["askedByAi"], &row["round"]), (200, &json!("open"), &json!(true), &json!(1)), "{row}");
    assert_eq!(say(&w, &maker.key, &row, "approve", "Mine is fine").await.0, 403, "not its own work");
    assert_eq!(say(&w, &guest, &row, "approve", "").await.0, 403);
    assert_eq!(say(&w, &hana, &row, "request_changes", " ").await.0, 400, "say which");
    let (status, advised) = say(&w, &helper.key, &row, "approve", "The numbers add up").await;
    assert_eq!((status, &advised["state"], &advised["verdicts"][0]["byAi"]), (200, &json!("open"), &json!(true)), "advice changes nothing");
    assert_eq!(say(&w, &hana, &row, "approve", "").await.0, 409, "somebody spoke in between");

    let (_, asked) = say(&w, &hana, &advised, "request_changes", "It needs a door").await;
    assert_eq!(asked["state"], "changes_requested");
    assert_eq!(again(&w, &helper.key, &asked).await.0, 403, "not its work");
    let (status, second) = again(&w, &maker.key, &asked).await;
    assert_eq!((status, &second["state"], &second["round"], second["verdicts"].as_array().unwrap().len()), (200, &json!("open"), &json!(2), 2), "{second}");
    let (_, approved) = say(&w, &milo, &second, "approve", "").await;
    assert_eq!((&approved["state"], &approved["verdicts"][2]["round"], &approved["verdicts"][2]["userId"]), (&json!("approved"), &json!(2), &json!(w.milo)));
    // Work that changes after the approval needs a new one.
    let (_, third) = again(&w, &maker.key, &approved).await;
    assert_eq!((&third["state"], &third["round"]), (&json!("open"), &json!(3)));

    assert_eq!(withdraw(&w, &helper.key, &third).await.0, 403);
    assert_eq!(withdraw(&w, &guest, &third).await.0, 403);
    let (_, gone) = withdraw(&w, &maker.key, &third).await;
    assert_eq!(gone["state"], "withdrawn");
    assert_eq!(say(&w, &hana, &gone, "approve", "").await.0, 409);
    let lines = w.log(maker.id).await;
    for event in ["review_asked", "review_renewed", "review_withdrawn"] {
        assert!(lines.iter().any(|line| line["event"] == event && line["targetId"] == row["reviewId"]), "{event}");
    }
    let w = w.restart().await;
    let (_, all) = w.call(Method::GET, &format!("/projects/{}/reviews", w.project), &w.person(w.hana), Value::Null).await;
    assert_eq!(all["reviews"], json!([gone]));
}

/// Work that went in waits for nobody any more, and says with what it went in. What a person
/// wants changed stops that.
#[tokio::test]
async fn a_review_ends_with_what_the_work_went_in_with() {
    let w = world().await;
    let (maker, helper) = (w.bot("maker", &[&w.project]).await, w.bot("helper", &[&w.project]).await);
    let hana = w.person(w.hana);
    let end = |who: &str, row: &Value, with: &str| {
        let (path, who) = (format!("/projects/{}/reviews/{}/withdraw", w.project, row["reviewId"].as_str().unwrap()), who.to_owned());
        let (body, w) = (json!({"expectedRevision": row["revision"], "wentInWith": with}), &w);
        async move { w.call(Method::POST, &path, &who, body).await }
    };
    let (_, row) = ask_review(&w, &maker.key, json!({})).await;
    assert_eq!(row.get("wentInWith"), None);
    assert_eq!(end(&helper.key, &row, "commit 1a2b3c4").await.0, 403, "not its work");
    assert_eq!(end(&maker.key, &row, " ").await.0, 400);
    assert_eq!(end(&maker.key, &row, &"x".repeat(201)).await.0, 400);

    let (_, asked) = say(&w, &hana, &row, "request_changes", "It needs a door").await;
    let (status, no) = end(&maker.key, &asked, "commit 1a2b3c4").await;
    assert_eq!(status, 403, "a person stopped it: {no}");
    assert_eq!(withdraw(&w, &maker.key, &asked).await.0, 403, "nor does it get rid of what the person said by taking the work back");
    let (_, second) = again(&w, &maker.key, &asked).await;
    let (status, went) = end(&maker.key, &second, "commit 1a2b3c4").await;
    assert_eq!((status, &went["state"], &went["wentInWith"]), (200, &json!("withdrawn"), &json!("commit 1a2b3c4")), "{went}");
    let all = briefing(&w, &hana, 0).await;
    assert_eq!((&all["reviews"]["total"], &all["reviewed"]["items"][0]["wentInWith"]), (&json!(0), &went["wentInWith"]), "Catch up says it too");
    assert_eq!(end(&maker.key, &went, "commit 5d6e7f8").await.0, 409, "it is over");
    assert_eq!(say(&w, &hana, &went, "approve", "").await.0, 409);

    let w = w.restart().await;
    let (_, all) = w.call(Method::GET, &format!("/projects/{}/reviews", w.project), &hana, Value::Null).await;
    assert_eq!(all["reviews"], json!([went]));
    let (_, third) = again(&w, &maker.key, &went).await;
    assert_eq!((&third["state"], third.get("wentInWith")), (&json!("open"), None), "a new round has not gone in");
}

#[tokio::test]
async fn a_review_points_at_something_that_can_be_opened_safely() {
    let w = world().await;
    let hana = w.person(w.hana);
    let item = |more: Value| {
        let mut item = json!({"label": "Plan"});
        for (key, value) in more.as_object().unwrap() {
            item[key] = value.clone();
        }
        json!({"items": [item]})
    };
    for bad in [
        item(json!({})),
        item(json!({"link": "javascript:alert(1)"})),
        item(json!({"link": "https://example.org/a b"})),
        item(json!({"link": "https://example.org", "lore": {"path": "a.txt"}})),
        item(json!({"lore": {"path": "../secret"}})),
        item(json!({"lore": {"path": "/etc/passwd"}})),
        item(json!({"lore": {"path": "a.txt", "startLine": 9, "endLine": 3}})),
        item(json!({"lore": {"path": "a.txt", "endLine": 3}})),
        json!({"title": " "}),
        json!({"taskId": "task_none"}),
        json!({"operationId": "x"}),
    ] {
        assert_eq!(ask_review(&w, &hana, bad.clone()).await.0, 400, "{bad}");
    }
    let operation = json!({"operationId": uuid::Uuid::new_v4()});
    let (_, first) = ask_review(&w, &hana, operation.clone()).await;
    assert_eq!(ask_review(&w, &hana, operation.clone()).await.1, first, "the same request again");
    let mut other = operation;
    other["title"] = json!("Something else");
    assert_eq!(ask_review(&w, &hana, other).await.0, 409);
    let (status, code) = ask_review(&w, &hana, item(json!({"lore": {"path": "src/shed.rs", "revision": "abc", "startLine": 4, "endLine": 9}}))).await;
    assert_eq!((status, &code["items"][0]["lore"]["path"]), (200, &json!("src/shed.rs")), "{code}");
    let all = briefing(&w, &hana, 0).await;
    assert_eq!((&all["reviews"]["total"], &all["reviewed"]["total"]), (&json!(2), &json!(0)));
    say(&w, &hana, &code, "approve", "").await;
    let all = briefing(&w, &hana, 0).await;
    assert_eq!((&all["reviews"]["total"], &all["reviewed"]["items"][0]["reviewId"]), (&json!(1), &code["reviewId"]));
}

async fn workroom(w: &World, who: &str) -> Value {
    let (status, all) = w.call(Method::GET, &format!("/projects/{}/workroom", w.project), who, Value::Null).await;
    assert_eq!(status, 200, "{all}");
    all
}
async fn check_in(w: &World, who: &str, body: Value) -> (u16, Value) {
    w.call(Method::POST, &format!("/projects/{}/workroom/me", w.project), who, body).await
}
async fn offer(w: &World, who: &str, task: &str, more: Value) -> (u16, Value) {
    let mut body = json!({"operationId": uuid::Uuid::new_v4(), "taskId": task, "done": "Half of it", "left": "The other half"});
    for (key, value) in more.as_object().unwrap() {
        body[key] = value.clone();
    }
    w.call(Method::POST, &format!("/projects/{}/handovers", w.project), who, body).await
}
async fn answer(w: &World, who: &str, row: &Value, answer: &str) -> (u16, Value) {
    let path = format!("/projects/{}/handovers/{}/answer", w.project, row["handoverId"].as_str().unwrap());
    w.call(Method::POST, &path, who, json!({"expectedRevision": row["revision"], "answer": answer})).await
}

#[tokio::test]
async fn the_workroom_tells_what_was_said_from_what_is_not_known() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let dig = card(&w, &hana, "Dig", json!({})).await;
    assert_eq!(claim(&w, &bot.key, &dig).await.0, 200);
    // A claimed card is no sign of somebody at work.
    let room = workroom(&w, &hana).await;
    assert_eq!((&room["people"], &room["silent"][0]["taskId"]), (&json!([]), &json!(dig)));

    let (status, said) = check_in(&w, &bot.key, json!({"state": "working", "taskId": dig, "note": "Second row"})).await;
    assert_eq!((status, &said["byAi"]), (200, &json!(true)), "{said}");
    assert_eq!(check_in(&w, &milo, json!({"state": "free", "freeFor": 2})).await.0, 200);
    for bad in [json!({"state": "sleeping"}), json!({"state": "working", "taskId": "task_none"}), json!({"state": "free", "freeFor": 51}), json!({"state": "working", "note": "x".repeat(301)})] {
        assert!([400, 422].contains(&check_in(&w, &hana, bad.clone()).await.0), "{bad}");
    }
    let room = workroom(&w, &hana).await;
    assert_eq!((room["people"].as_array().unwrap().len(), &room["silent"], room.get("yourComputer")), (2, &json!([]), None));
    let ai = room["people"].as_array().unwrap().iter().find(|row| row["byAi"] == true).unwrap();
    assert_eq!((&ai["taskTitle"], &ai["fresh"], &ai["note"]), (&json!("Dig"), &json!(true), &json!("Second row")));

    // Who stops is gone, and who leaves the Project too.
    let me = format!("/projects/{}/workroom/me", w.project);
    assert_eq!(w.call(Method::DELETE, &me, &milo, Value::Null).await.0, 200);
    assert_eq!(workroom(&w, &hana).await["people"].as_array().unwrap().len(), 1);
    let other = format!("/projects/{}/workroom", w.other);
    assert_ne!(w.call(Method::GET, &other, &milo, Value::Null).await.0, 200);
    assert_ne!(w.call(Method::POST, &format!("{other}/me"), &milo, json!({"state": "free"})).await.0, 200);
    // A restart knows of nobody at work, and says so of the card.
    let w = w.restart().await;
    let room = workroom(&w, &w.person(w.hana)).await;
    assert_eq!((&room["people"], &room["silent"][0]["taskId"]), (&json!([]), &json!(dig)));
}

#[tokio::test]
async fn a_card_changes_hands_only_when_somebody_takes_it() {
    let w = world().await;
    let (from, to) = (w.bot("from", &[&w.project]).await, w.bot("to", &[&w.project]).await);
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let dig = card(&w, &hana, "Dig", json!({})).await;
    let plant = card(&w, &hana, "Plant", json!({"waitsOnTaskIds": [dig]})).await;
    assert_eq!(offer(&w, &from.key, &dig, json!({})).await.0, 403, "it does not hold it");
    claim(&w, &from.key, &dig).await;
    assert_eq!(offer(&w, &from.key, &dig, json!({"left": " "})).await.0, 400);
    assert_eq!(offer(&w, &from.key, &dig, json!({"toUserId": 999_999})).await.0, 400);
    let operation = json!({"operationId": uuid::Uuid::new_v4(), "toUserId": to.id});
    let (status, offered) = offer(&w, &from.key, &dig, operation.clone()).await;
    assert_eq!((status, &offered["state"]), (200, &json!("offered")), "{offered}");
    assert_eq!(offer(&w, &from.key, &dig, operation).await.1, offered, "the same request again");
    assert_eq!(offer(&w, &from.key, &dig, json!({})).await.0, 409, "one offer at a time");
    assert_eq!(read(&w, &hana, &dig).await["assigneeUserId"], json!(from.id), "offered is not taken");
    assert_eq!(workroom(&w, &hana).await["offers"][0]["taskTitle"], "Dig");

    assert_eq!(answer(&w, &milo, &offered, "accept").await.0, 403, "offered to somebody else");
    assert_eq!(answer(&w, &to.key, &offered, "take_back").await.0, 403);
    let (status, taken) = answer(&w, &to.key, &offered, "accept").await;
    assert_eq!((status, &taken["state"], &taken["answeredByUserId"]), (200, &json!("accepted"), &json!(to.id)), "{taken}");
    assert_eq!(read(&w, &hana, &dig).await["assigneeUserId"], json!(to.id));
    assert_eq!(answer(&w, &to.key, &offered, "accept").await.0, 409);
    let room = workroom(&w, &hana).await;
    assert_eq!((&room["offers"], &room["answered"][0]["state"]), (&json!([]), &json!("accepted")));

    // An offer dies with a card that moved on, and is no way round the order of the cards.
    let (_, stale) = offer(&w, &to.key, &dig, json!({})).await;
    assert_eq!(change(&w, &hana, &dig, json!({"assigneeUserId": w.milo})).await.0, 200);
    assert_eq!(workroom(&w, &hana).await["offers"], json!([]));
    assert_eq!(answer(&w, &hana, &stale, "accept").await.0, 409);
    let (_, early) = offer(&w, &hana, &plant, json!({})).await;
    assert_eq!(answer(&w, &to.key, &early, "accept").await.0, 403);
    assert_eq!(answer(&w, &milo, &early, "accept").await.0, 200);
    let w = w.restart().await;
    assert_eq!(read(&w, &w.person(w.hana), &plant).await["assigneeUserId"], json!(w.milo));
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
    let (_, plan) = ask_review(&w, &hana, json!({"title": "BEFORE"})).await;
    let dig = card(&w, &hana, "Dig", json!({})).await;
    let (_, gift) = offer(&w, &hana, &dig, json!({"left": "BEFORE"})).await;
    for path in ["briefing", "decisions", "reviews", "workroom"] {
        assert_ne!(w.call(Method::GET, &format!("/projects/{}/{path}", w.project), &bot.key, Value::Null).await.0, 200);
    }
    assert_eq!(space("ai").await.0, 200);
    assert_eq!(decide(&w, &hana, json!({"question": "AFTER", "approve": true})).await.0, 200);
    let (all, listed) = (briefing(&w, &bot.key, 0).await, decisions(&w, &bot.key).await);
    let (_, reviews) = w.call(Method::GET, &format!("/projects/{}/reviews", w.project), &bot.key, Value::Null).await;
    let seen = format!("{all}{}{reviews}{}", json!(listed), workroom(&w, &bot.key).await);
    assert_eq!(find(&w, &bot.key, "q=before").await["total"], 0);
    assert!(find(&w, &hana, "q=before").await["total"].as_u64().unwrap() >= 4);
    assert_eq!(say(&w, &bot.key, &plan, "comment", "Hello").await.0, 404);
    assert_eq!(answer(&w, &bot.key, &gift, "accept").await.0, 404);
    assert!(seen.contains("AFTER") && !seen.contains("BEFORE"), "{seen}");
    assert_eq!(decisions(&w, &hana).await.len(), 2);
    assert_eq!(briefing(&w, &hana, 0).await["threads"]["total"], 1);
}

async fn find(w: &World, who: &str, query: &str) -> Value {
    let (status, all) = w.call(Method::GET, &format!("/projects/{}/search?{query}", w.project), who, Value::Null).await;
    assert_eq!(status, 200, "{all}");
    all
}

#[tokio::test]
async fn a_search_finds_every_kind_and_nothing_of_a_closed_room() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let sheds = |room: &str| {
        let (w, room, who) = (&w, room.to_owned(), &hana);
        async move {
            let task = json!({"operationId": uuid::Uuid::new_v4(), "title": "Paint the shed", "notes": "Two coats of Teal", "status": "todo", "priority": "medium"});
            assert_eq!(w.call(Method::POST, &format!("/projects/{room}/tasks"), who, task).await.0, 200);
            let made = json!({"operationId": uuid::Uuid::new_v4(), "question": "Colour of the shed?", "answer": "Teal", "approve": true});
            assert_eq!(w.call(Method::POST, &format!("/projects/{room}/decisions"), who, made).await.0, 200);
            assert_eq!(w.call(Method::POST, &format!("/wiki/{room}/pages"), who, json!({"title": "Paints", "body": "Teal for the shed, white inside"})).await.0, 200);
            assert_eq!(w.call(Method::POST, &format!("/forum/{room}/threads"), who, json!({"title": "Shed", "body": "I like teal"})).await.0, 200);
            for text in ["The teal shed looks good", "wabi-e2ee-v1:teal shed"] {
                w.state.wdb.send_message(&room, w.hana, text, false, &[]).await.unwrap();
            }
        }
    };
    sheds(&w.project).await;
    sheds(&w.other).await;
    ask_review(&w, &hana, json!({"title": "Shed in teal"})).await;

    let all = find(&w, &hana, "q=TEAL%20shed").await;
    let kinds = |all: &Value| {
        let mut kinds: Vec<_> = all["items"].as_array().unwrap().iter().map(|hit| hit["kind"].as_str().unwrap().to_owned()).collect();
        kinds.sort();
        kinds
    };
    assert_eq!(kinds(&all), ["card", "decision", "message", "page", "post", "review"], "{all}");
    assert_eq!((&all["olderMessagesNotRead"], &all["roomsSearched"]), (&json!(false), &json!(1)));
    let decision = all["items"].as_array().unwrap().iter().find(|hit| hit["kind"] == "decision").unwrap();
    assert_eq!((&decision["state"], &decision["snippet"]), (&json!("approved"), &json!("Teal")));
    assert_eq!(kinds(&find(&w, &hana, "q=teal&kind=page").await), ["page"]);
    assert_eq!(find(&w, &hana, "q=teal%20submarine").await["total"], 0);
    assert_eq!(find(&w, &hana, "q=teal&untilMicros=5").await["total"], 0);
    assert_eq!(find(&w, &bot.key, "q=teal%20shed").await["total"], all["total"]);

    // Everywhere is where this person is, and an AI does not get it.
    assert_eq!(find(&w, &hana, "q=teal%20shed&everywhere=true").await["roomsSearched"], 2);
    let for_milo = find(&w, &milo, "q=teal%20shed&everywhere=true").await;
    assert!(!for_milo.to_string().contains(&w.other), "{for_milo}");
    let path = |room: &str, query: &str| format!("/projects/{room}/search?{query}");
    assert_eq!(w.call(Method::GET, &path(&w.project, "q=teal&everywhere=true"), &bot.key, Value::Null).await.0, 403);
    assert_ne!(w.call(Method::GET, &path(&w.other, "q=teal"), &milo, Value::Null).await.0, 200);
    assert_ne!(w.call(Method::GET, &path(&w.other, "q=teal"), &bot.key, Value::Null).await.0, 200);
    for bad in ["q=", "q=a", "q=teal&kind=secret"] {
        assert_eq!(w.call(Method::GET, &path(&w.project, bad), &hana, Value::Null).await.0, 400, "{bad}");
    }
}

fn rule_for(trigger: Value) -> Value {
    json!({"operationId": uuid::Uuid::new_v4(), "name": "Check it", "trigger": trigger, "card": {"title": "Check: {title}", "priority": "high", "dueInDays": 2}, "turnOn": true})
}
async fn new_rule(w: &World, who: &str, body: Value) -> (u16, Value) {
    w.call(Method::POST, &format!("/projects/{}/automations", w.project), who, body).await
}
async fn switch(w: &World, who: &str, rule: &Value, state: &str) -> (u16, Value) {
    let path = format!("/projects/{}/automations/{}", w.project, rule["ruleId"].as_str().unwrap());
    w.call(Method::PUT, &path, who, json!({"expectedRevision": rule["revision"], "state": state})).await
}
async fn made(w: &World) -> Vec<String> {
    wabi_server::project_rules::look(&w.state, chrono::Utc::now().timestamp_micros()).await;
    w.state.wdb.list_project_tasks(&w.project).unwrap().into_iter().filter(|card| card.task_id.starts_with("task_auto_")).map(|card| card.title).collect()
}

#[tokio::test]
async fn an_automation_makes_one_card_for_each_cause_and_only_once_a_person_turned_it_on() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let hana = w.person(w.hana);
    let guest = w.as_guest(w.guest("visitor", &w.project).await);
    let finished = json!({"kind": "card_finished", "titleHas": "roof"});
    assert_eq!(new_rule(&w, &bot.key, rule_for(finished.clone())).await.0, 403);
    assert_eq!(new_rule(&w, &guest, rule_for(finished.clone())).await.0, 403);
    let mut idea = rule_for(finished);
    idea["turnOn"] = json!(false);
    idea["card"]["assigneeUserId"] = json!(bot.id);
    let (status, rule) = new_rule(&w, &bot.key, idea).await;
    assert_eq!((status, &rule["state"]), (200, &json!("suggested")), "{rule}");
    let early = card(&w, &hana, "Roof, first", json!({"status": "done"})).await;
    assert!(made(&w).await.is_empty(), "a suggestion does nothing");
    assert_eq!(switch(&w, &bot.key, &rule, "on").await.0, 403);
    let (status, rule) = switch(&w, &hana, &rule, "on").await;
    assert_eq!((status, &rule["turnedOnByUserId"]), (200, &json!(w.hana)));
    assert!(made(&w).await.is_empty(), "what happened before does not count");

    let roof = card(&w, &hana, "Mend the roof", json!({})).await;
    card(&w, &hana, "Mend the door", json!({"status": "done"})).await;
    assert_eq!(change(&w, &hana, &roof, json!({"status": "done"})).await.0, 200);
    assert_eq!(made(&w).await, ["Check: Mend the roof"]);
    assert_eq!(made(&w).await.len(), 1, "looked at again");
    let w = w.restart().await;
    let hana = w.person(w.hana);
    assert_eq!(made(&w).await.len(), 1, "and after a restart");
    let check = w.state.wdb.list_project_tasks(&w.project).unwrap().into_iter().find(|card| card.task_id.starts_with("task_auto_")).unwrap();
    assert_eq!((check.assignee_user_id, check.created_by_user_id, check.priority.as_str()), (Some(bot.id as u64), w.hana, "high"));
    // Finishing what the rule made does not set it off again.
    assert_eq!(change(&w, &hana, &check.task_id, json!({"status": "done"})).await.0, 200);
    assert_eq!(made(&w).await.len(), 1);

    // It does no more than the person who turned it on may do here.
    let later = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    assert_eq!(change(&w, &hana, &early, json!({"status": "todo"})).await.0, 200);
    assert_eq!(change(&w, &hana, &early, json!({"status": "done"})).await.0, 200);
    w.state.get_blacklist().await.unwrap().restrict_channel(&w.project, w.hana as i64, "cool off", Some(later)).await.unwrap();
    assert_eq!(made(&w).await.len(), 1);
    let (_, all) = w.call(Method::GET, &format!("/projects/{}/automations", w.project), &w.person(w.milo), Value::Null).await;
    assert_eq!((&all["automations"][0]["state"], &all["automations"][0]["runs"][0]["outcome"]), (&json!("off"), &json!("no_right")), "{all}");
}

#[tokio::test]
async fn a_form_makes_a_card_and_an_agreed_decision_or_a_free_card_sets_a_rule_off() {
    let w = world().await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    for bad in [
        json!({"kind": "schedule", "weekdays": [], "minuteOfDay": 1, "utcOffsetMinutes": 0}),
        json!({"kind": "schedule", "weekdays": [7], "minuteOfDay": 1, "utcOffsetMinutes": 0}),
        json!({"kind": "schedule", "weekdays": [1], "minuteOfDay": 1440, "utcOffsetMinutes": 0}),
        json!({"kind": "form", "questions": []}),
        json!({"kind": "run_a_program"}),
    ] {
        assert!([400, 422].contains(&new_rule(&w, &hana, rule_for(bad.clone())).await.0), "{bad}");
    }
    let (_, form) = new_rule(&w, &hana, rule_for(json!({"kind": "form", "questions": [{"label": "What is broken?", "required": true}, {"label": "Where?"}]}))).await;
    let path = format!("/projects/{}/automations/{}/form", w.project, form["ruleId"].as_str().unwrap());
    let fill = |answers: Value| json!({"operationId": uuid::Uuid::new_v4(), "expectedRevision": form["revision"], "answers": answers});
    assert_eq!(w.call(Method::POST, &path, &milo, fill(json!([" ", "Kitchen"]))).await.0, 400);
    assert_eq!(w.call(Method::POST, &path, &milo, fill(json!(["Tap"]))).await.0, 409);
    let sent = fill(json!(["The tap", "Kitchen"]));
    for _ in 0..2 {
        let (status, said) = w.call(Method::POST, &path, &milo, sent.clone()).await;
        assert_eq!(status, 200, "{said}");
    }
    let cards = w.state.wdb.list_project_tasks(&w.project).unwrap();
    assert_eq!((cards.len(), cards[0].title.as_str(), cards[0].created_by_user_id), (1, "Check: The tap", w.milo));
    assert!(cards[0].description.contains("**Where?**\nKitchen"));
    // The same number with other words is said, not swallowed. Once the card moved on, a repeat is just a repeat.
    let mut other = sent.clone();
    other["answers"] = json!(["The tap", "Kitchen, left of the window"]);
    let (status, said) = w.call(Method::POST, &path, &milo, other.clone()).await;
    assert_eq!((status, said["error"].as_str().unwrap().contains("sent before")), (409, true), "{said}");
    assert_eq!(change(&w, &hana, &cards[0].task_id, json!({"status": "in_progress"})).await.0, 200);
    assert_eq!(w.call(Method::POST, &path, &milo, sent.clone()).await.0, 200);
    assert_eq!(w.state.wdb.list_project_tasks(&w.project).unwrap().len(), 1);
    let (_, off) = switch(&w, &hana, &form, "off").await;
    assert_eq!(w.call(Method::POST, &path, &milo, fill(json!(["Tap", ""]))).await.0, 409);
    assert_eq!(switch(&w, &hana, &off, "deleted").await.0, 200);
    assert_eq!(switch(&w, &hana, &off, "on").await.0, 404);

    for kind in ["decision_agreed", "card_ready"] {
        assert_eq!(new_rule(&w, &hana, rule_for(json!({"kind": kind}))).await.0, 200);
    }
    decide(&w, &hana, json!({"question": "Which tap?", "approve": true})).await;
    decide(&w, &hana, json!({"question": "Only an idea?"})).await;
    let buy = card(&w, &hana, "Buy the tap", json!({})).await;
    card(&w, &hana, "Fit the tap", json!({"waitsOnTaskIds": [buy]})).await;
    assert_eq!(change(&w, &hana, &buy, json!({"status": "done"})).await.0, 200);
    let mut cards = made(&w).await;
    cards.sort();
    assert_eq!(cards, ["Check: Fit the tap", "Check: The tap", "Check: Which tap?"]);
}

#[tokio::test]
async fn long_answers_go_on_in_the_notes_and_too_long_ones_are_refused() {
    let w = world().await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let questions: Vec<_> = (1..=17).map(|n| json!({"label": format!("Part {n}")})).collect();
    let (_, form) = new_rule(&w, &hana, rule_for(json!({"kind": "form", "questions": questions}))).await;
    let path = format!("/projects/{}/automations/{}/form", w.project, form["ruleId"].as_str().unwrap());
    let fill = |answers: Vec<String>| json!({"operationId": uuid::Uuid::new_v4(), "expectedRevision": form["revision"], "answers": answers});
    let long = |n: usize| if n < 14 { format!("{n}:{}", "ö".repeat(1990)) } else { String::new() };
    let (status, said) = w.call(Method::POST, &path, &milo, fill((0..17).map(long).collect())).await;
    assert_eq!(status, 200, "{said}");
    let card = &w.state.wdb.list_project_tasks(&w.project).unwrap()[0];
    assert!(card.notes.starts_with("**Part "), "{}", &card.notes[..40]);
    assert!(card.description.chars().count() <= 16_000 && card.notes.chars().count() <= 16_000);
    for n in 0..14 {
        let whole = format!("**Part {}**\n{}", n + 1, long(n));
        assert!(card.description.contains(&whole) || card.notes.contains(&whole), "part {n} is cut");
    }
    let (status, said) = w.call(Method::POST, &path, &milo, fill(vec!["x".repeat(2000); 17])).await;
    assert_eq!((status, said["error"].as_str().unwrap().contains("too long for one card")), (400, true), "{said}");
}

#[tokio::test]
async fn a_rule_of_somebody_who_was_banned_makes_nothing_more() {
    let w = world().await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    assert_eq!(new_rule(&w, &hana, rule_for(json!({"kind": "card_finished"}))).await.0, 200);
    w.state.get_blacklist().await.unwrap().add_user(w.hana as i64, "left", None).await.unwrap();
    card(&w, &milo, "Sweep", json!({"status": "done"})).await;
    assert!(made(&w).await.is_empty());
    assert_eq!(json!(w.state.wdb.list_project_rules(&w.project).unwrap()[0].state), json!("off"));
}

#[tokio::test]
async fn a_rule_stops_after_enough_cards_in_one_day() {
    let w = world().await;
    let hana = w.person(w.hana);
    assert_eq!(new_rule(&w, &hana, rule_for(json!({"kind": "card_finished"}))).await.0, 200);
    for at in 0..23 {
        card(&w, &hana, &format!("Card {at}"), json!({"status": "done"})).await;
    }
    assert_eq!(made(&w).await.len(), 20);
    let rule = &w.state.wdb.list_project_rules(&w.project).unwrap()[0];
    // One note that it was enough, not one for each card that was left out.
    assert_eq!((rule.runs.len(), json!(rule.runs[0].outcome)), (21, json!("too_many")));
    assert_eq!(made(&w).await.len(), 20);
}
