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

#[tokio::test]
async fn wiki_research_stays_in_the_room_and_skips_code_images_and_deleted_text() {
    let w = world().await;
    let bot = w.bot("ai", &[&w.project]).await;
    let person = w.person(w.hana);
    let base = format!("/wiki/{}", w.project);
    let body = "## Water\n[Sample](https://example.org/report) and [again](https://example.org/report)\n\nhttps://example.net/guide\n\n\x60https://example.org/code\x60\n\n![img](https://example.org/image)\n\n[unsafe](javascript:bad)\n\n[credentials](https://a:b@example.net/)";
    let (status, page) = w.call(Method::POST, &format!("{base}/pages"), &person, json!({"title":"Canal", "body":body})).await;
    assert_eq!(status, 200, "{page}");
    let id = page["pageId"].as_str().unwrap();
    let sources = format!("{base}/explore?pageId={id}&view=sources");
    let (status, found) = w.call(Method::GET, &sources, &bot.key, json!({})).await;
    assert_eq!(status, 200, "{found}");
    assert_eq!(found["total"], 2, "{found}");
    assert_eq!(found["items"][0]["section"], "Water");
    assert_eq!(found["items"][0]["line"], 2);
    assert_eq!(found["items"][1]["host"], "example.net");
    let search = format!("{base}/explore?query=water");
    assert_eq!(w.call(Method::GET, &search, &bot.key, json!({})).await.1["total"], 1);
    assert_eq!(w.call(Method::GET, &format!("{base}/explore?query=%20"), &bot.key, json!({})).await.0, 400);
    assert_ne!(w.call(Method::GET, &format!("/wiki/{}/explore?query=water", w.other), &bot.key, json!({})).await.0, 200);
    assert_eq!(w.call(Method::DELETE, &format!("{base}/pages/{id}?expectedUpdatedAtMicros={}", page["updatedAtMicros"]), &person, json!({})).await.0, 200);
    assert_eq!(w.call(Method::GET, &sources, &bot.key, json!({})).await.0, 404);
    assert_eq!(w.call(Method::GET, &search, &bot.key, json!({})).await.1["total"], 0);
}

#[tokio::test]
async fn moving_a_branch_checks_ancestry_and_preserves_the_page() {
    let w = world().await;
    let person = w.person(w.hana);
    let pages = format!("/wiki/{}/pages", w.project);
    let root = w.call(Method::POST, &pages, &person, json!({"title":"Area","body":"Notes"})).await.1;
    let child = w.call(Method::POST, &pages, &person, json!({"title":"Map","body":"Path","parentPageId":root["pageId"]})).await.1;
    let at = |p: &Value| format!("{pages}/{}", p["pageId"].as_str().unwrap());
    let edit = |p: &Value, parent: &Value| json!({
        "title":p["title"], "body":p["body"], "expectedUpdatedAtMicros":p["updatedAtMicros"], "parentPageId":parent
    });
    assert_eq!(w.call(Method::PUT, &at(&root), &person, edit(&root, &child["pageId"])).await.0, 400);
    assert_eq!(w.call(Method::PUT, &at(&root), &person, edit(&root, &root["pageId"])).await.0, 400);
    assert_eq!(w.call(Method::PUT, &at(&root), &person, edit(&root, &json!("missing"))).await.0, 404);
    let (status, moved) = w.call(Method::PUT, &at(&child), &person, edit(&child, &json!(""))).await;
    assert_eq!(status, 200, "{moved}");
    assert_eq!(moved["parentPageId"], "");
    assert_eq!(moved["body"], "Path");
    assert_eq!(w.call(Method::PUT, &at(&child), &person, edit(&child, &root["pageId"])).await.0, 409);
}
