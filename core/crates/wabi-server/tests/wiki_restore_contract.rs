//! People can always undo what an AI wrote on a wiki page, and lose nothing by it.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use guardrail_world::world;
use serde_json::{json, Value};

#[tokio::test]
async fn an_earlier_text_comes_back_in_one_step_after_an_ai_wrote_over_it() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    // The AI has used up its writes, so the way back depends on no limit.
    w.limits(1, 1).await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let pages = format!("/wiki/{}/pages", w.project);
    let page = w.call(Method::POST, &pages, &hana, json!({"title": "Pond", "body": "Text of a person"})).await.1;
    let at = format!("{pages}/{}", page["pageId"].as_str().unwrap());
    let over = json!({"expectedUpdatedAtMicros": page["updatedAtMicros"], "title": "Robots", "body": "Text of an AI"});
    let (status, written) = w.call(Method::PUT, &at, &bot.key, over.clone()).await;
    assert_eq!(status, 200, "{written}");
    let versions = |answer: Value| answer["revisions"].as_array().unwrap().clone();
    let kept = versions(w.call(Method::GET, &format!("{at}/revisions"), &milo, json!({})).await.1);
    let hers = kept.iter().find(|version| version["body"] == "Text of a person").unwrap();
    assert_eq!(hers["editorUserId"], bot.id, "a version names who replaced it, which the screen has to say");
    // One request, as the button "Restore this version" sends it.
    let back = |token: &Value| json!({"expectedUpdatedAtMicros": token, "title": hers["title"], "body": hers["body"]});
    assert_eq!(w.call(Method::PUT, &at, &milo, back(&page["updatedAtMicros"])).await.0, 409, "only over the text that was seen");
    let (status, restored) = w.call(Method::PUT, &at, &milo, back(&written["updatedAtMicros"])).await;
    assert_eq!((status, &restored["title"], &restored["body"]), (200, &json!("Pond"), &json!("Text of a person")));
    let kept = versions(w.call(Method::GET, &format!("{at}/revisions"), &hana, json!({})).await.1);
    assert!(kept.iter().any(|version| version["body"] == "Text of an AI" && version["title"] == "Robots"), "{kept:?}");
    // And the AI cannot write over it again at once with what it knew.
    assert_ne!(w.call(Method::PUT, &at, &bot.key, over).await.0, 200);
}

/// A deleted page is gone for good, so an AI deletes only what nobody else wrote on.
#[tokio::test]
async fn an_ai_does_not_delete_a_page_a_person_wrote_on() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let milo = w.person(w.milo);
    let pages = format!("/wiki/{}/pages", w.project);
    let new = || w.call(Method::POST, &pages, &bot.key, json!({"title": "Pond", "body": "Stub of an AI"}));
    let (shared, own) = (new().await.1, new().await.1);
    let gone = |page: &Value| format!("{pages}/{}?expectedUpdatedAtMicros={}", page["pageId"].as_str().unwrap(), page["updatedAtMicros"]);
    let at = format!("{pages}/{}", shared["pageId"].as_str().unwrap());
    let (_, worked) = w.call(Method::PUT, &at, &milo, json!({"expectedUpdatedAtMicros": shared["updatedAtMicros"], "title": "Pond", "body": "Hours of work"})).await;
    let (status, why) = w.call(Method::DELETE, &gone(&worked), &bot.key, json!({})).await;
    assert_eq!(status, 403, "{why}");
    // Also after the AI has written over it: the person's text is one of the versions.
    let (_, over) = w.call(Method::PUT, &at, &bot.key, json!({"expectedUpdatedAtMicros": worked["updatedAtMicros"], "title": "Pond", "body": "AI again"})).await;
    assert_eq!(w.call(Method::DELETE, &gone(&over), &bot.key, json!({})).await.0, 403);
    assert_eq!(w.call(Method::GET, &at, &milo, json!({})).await.0, 200);
    assert_eq!(w.call(Method::DELETE, &gone(&own), &bot.key, json!({})).await.0, 200, "its own page it may");
}
