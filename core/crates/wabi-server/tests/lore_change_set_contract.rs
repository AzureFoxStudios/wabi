//! Several files as one change: one revision, all of it or none, also onto a review branch.
//! The Lore program here is a stand-in (`fixtures/lore_repo.rs`).
//! `core/addons/lore/backend/tests/real_lore_binary.rs` asks the real one.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;
#[path = "fixtures/lore_repo.rs"]
mod lore_repo;

use axum::{body::to_bytes, http::Method};
use lore_repo::*;
use member_ai_world::*;
use serde_json::{json, Value};
use std::time::Duration;
use wabidb::domain::ChannelKind;

#[tokio::test]
async fn several_files_go_in_together_as_one_revision() {
    let r = repo().await;
    let owner = r.w.person(r.w.owner);
    let (status, first) = r.send(&owner, json!({"message": "Three files"}), &[("a.txt", "a1"), ("old/gone.txt", "g1"), ("stays.txt", "s1")]).await;
    assert_eq!(status, 200, "{first}");
    assert_eq!(first["pendingReview"], false);

    let etag = wabi_lore::etag_for_bytes(b"a1");
    let head = json!({"message": "Änderung in one", "remove": ["old/gone.txt"], "expect": {"a.txt": etag, "older": "", "old/gone.txt": wabi_lore::etag_for_bytes(b"g1")}});
    let (status, second) = r.send(&owner, head, &[("a.txt", "a2"), ("new/ü 1.txt", "n1"), ("older", "o1")]).await;
    assert_eq!(status, 200, "{second}");
    let revision = second["revision"].as_str().unwrap();
    assert_ne!(first["revision"], second["revision"]);
    assert_eq!(r.files(), map(&[("a.txt", "a2"), ("new/ü 1.txt", "n1"), ("older", "o1"), ("stays.txt", "s1")]));

    let feed = r.feed().await;
    let by = r.w.owner;
    let mine: Vec<_> = feed.iter().filter(|line| line.2 == revision).map(|line| (line.0.as_str(), line.1.as_str(), line.3)).collect();
    assert_eq!(mine, [("a.txt", "upload", by), ("new/ü 1.txt", "upload", by), ("older", "upload", by), ("old/gone.txt", "delete", by)]);
    let history = r.get("/history").await;
    assert_eq!(history.as_array().unwrap().len(), 2, "{history}");
    assert!(history.as_array().unwrap().iter().any(|line| line["hash"] == revision && line["message"] == "Änderung in one"));
    assert_eq!(r.get("/manifest").await["headRevision"], revision);
    // The files of a revision can be read by its name.
    let (status, words) = r.raw("GET", &format!("/files/a.txt?revision={}", first["revision"].as_str().unwrap()), &owner, Vec::new()).await;
    assert_eq!((status, words.as_slice()), (200, &b"a1"[..]));

    // The same once more is no revision.
    let (status, again) = r.send(&owner, json!({"message": "again"}), &[("a.txt", "a2")]).await;
    assert_eq!((status, &again["unchanged"]), (200, &json!(true)), "{again}");
    assert_eq!(r.feed().await.len(), feed.len());
    assert!(r.tidy());
}

#[tokio::test]
async fn a_change_that_cannot_go_in_as_a_whole_changes_nothing() {
    let r = repo().await;
    let owner = r.w.person(r.w.owner);
    let start = [("a.txt", "a1"), ("dir/b.txt", "b1")];
    assert_eq!(r.send(&owner, json!({"message": "start"}), &start).await.0, 200);
    let feed = r.feed().await;
    let untouched = async |what: &str| {
        assert_eq!(r.files(), map(&start), "{what}");
        assert_eq!(r.feed().await, feed, "{what}");
        assert!(r.tidy(), "{what}");
    };

    // Somebody changed one of the files meanwhile, or made one that was to be new.
    let (status, told) = r.send(&owner, json!({"message": "late", "expect": {"a.txt": "abc", "dir/b.txt": ""}}), &[("a.txt", "a2"), ("c.txt", "c")]).await;
    assert_eq!((status, &told["type"]), (409, &json!("StaleEtag")), "{told}");
    assert!(told["error"].as_str().unwrap().contains("a.txt, dir/b.txt"), "{told}");
    untouched("stale").await;

    for (what, wanted, head, files) in [
        ("ignored", 422, json!({"message": "m"}), vec![("a.txt", "a2"), ("node_modules/x.js", "x")]),
        ("outside", 400, json!({"message": "m"}), vec![("a.txt", "a2"), ("../x", "x")]),
        ("the same path twice", 400, json!({"message": "m"}), vec![("a.txt", "a2"), ("dir//b.txt", "b2")]),
        ("Lore's own", 400, json!({"message": "m", "remove": [".lore/x"]}), vec![("a.txt", "a2")]),
        ("ignore list", 400, json!({"message": "m"}), vec![(".wabiignore", "*")]),
        ("both ways", 400, json!({"message": "m", "remove": ["a.txt"]}), vec![("a.txt", "a2")]),
        ("no files", 400, json!({"message": "m"}), vec![]),
        ("an option", 400, json!({"message": "--force"}), vec![("a.txt", "a2")]),
        ("a word nobody knows", 400, json!({"message": "m", "delete": ["a.txt"]}), vec![("a.txt", "a2")]),
        ("a working branch", 400, json!({"message": "m", "branch": "main"}), vec![("a.txt", "a2")]),
    ] {
        let (status, told) = r.send(&owner, head, &files).await;
        assert_eq!(status, wanted, "{what}: {told}");
        untouched(what).await;
    }
    assert_eq!(r.raw("POST", "/change-sets", &owner, b"no zip".to_vec()).await.0, 400);

    // The program refuses the commit, after the files were written.
    std::fs::write(r.w.file("broken"), "").unwrap();
    let head = json!({"message": "broken", "remove": ["dir/b.txt"]});
    assert!(r.send(&owner, head.clone(), &[("a.txt", "a2"), ("deep/er/c.txt", "c")]).await.0 >= 500);
    std::fs::remove_file(r.w.file("broken")).unwrap();
    untouched("broken").await;
    assert!(!r.tree.join("deep").exists());
    // The next person's change holds only what is theirs.
    let (status, _) = r.raw("PUT", "/files/theirs.txt?message=theirs", &r.w.person(r.w.admin), b"t".to_vec()).await;
    assert_eq!(status, 200);
    assert_eq!(r.feed().await.len(), feed.len() + 1);
    assert_eq!(r.files(), map(&[("a.txt", "a1"), ("dir/b.txt", "b1"), ("theirs.txt", "t")]));
}

/// Files that wait to be published still wait when somebody else's change with one of them doesn't go in.
#[tokio::test]
async fn what_waits_still_waits_after_a_change_that_failed() {
    let r = repo().await;
    let (owner, admin) = (r.w.person(r.w.owner), r.w.person(r.w.admin));
    assert_eq!(r.send(&owner, json!({"message": "start"}), &[("a.txt", "a1"), (".paths", "p1")]).await.0, 200);
    for (path, words) in [("a.txt", "a waits"), ("b.txt", "b waits")] {
        assert_eq!(r.raw("PUT", &format!("/files/{path}?stageOnly=true"), &owner, words.as_bytes().to_vec()).await.0, 200);
    }
    let waits = map(&[(".paths", "p1"), ("a.txt", "a waits"), ("b.txt", "b waits")]);
    assert_eq!(r.send(&admin, json!({"message": "late", "expect": {"a.txt": "abc"}}), &[("a.txt", "a2")]).await.0, 409);
    std::fs::write(r.w.file("broken"), "").unwrap();
    assert!(r.send(&admin, json!({"message": "broken"}), &[("a.txt", "a2"), (".paths", "p2")]).await.0 >= 500);
    std::fs::remove_file(r.w.file("broken")).unwrap();
    assert_eq!(r.files(), waits);
    let status = r.lore.status(r.number).await.unwrap();
    assert!(status.contains("a.txt") && status.contains("b.txt"), "{status}");
    // It goes in the second time, and the other file still waits.
    assert_eq!(r.send(&admin, json!({"message": "now"}), &[("a.txt", "a2")]).await.0, 200);
    let status = r.lore.status(r.number).await.unwrap();
    assert!(!status.contains("a.txt") && status.contains("b.txt"), "{status}");
}

/// A second round for a review fails, and so does undoing it. The project then stays on the
/// review branch until that is settled: from its own branch it would look as if it had gone in.
#[tokio::test]
async fn a_review_change_that_could_not_be_undone_at_once_is_undone_later() {
    let r = repo().await;
    let owner = r.w.person(r.w.owner);
    let start = [("a.txt", "a1"), ("b.txt", "b1")];
    assert_eq!(r.send(&owner, json!({"message": "start"}), &start).await.0, 200);
    let head = json!({"message": "an idea", "branch": "uploads/idea"});
    let (_, first) = r.send(&owner, head.clone(), &[("a.txt", "a2")]).await;
    let lines = r.feed().await.len();
    for flag in ["broken", "broken-too"] { std::fs::write(r.w.file(flag), "").unwrap(); }
    assert!(r.send(&owner, head.clone(), &[("a.txt", "a3"), ("c.txt", "c")]).await.0 >= 500);
    assert!(r.raw("POST", "/snapshot", &owner, br#"{"message":"beside it"}"#.to_vec()).await.0 >= 400);
    assert!(r.raw("PUT", "/files/later.txt?stageOnly=true", &owner, b"l".to_vec()).await.0 >= 400);
    for flag in ["broken", "broken-too"] { std::fs::remove_file(r.w.file(flag)).unwrap(); }
    // An undo that was cut off while it cleared up: part of what it kept is gone.
    let kept = r.w.file("lore").join(format!("set-{}", r.number)).join("a.txt");
    assert_eq!(std::fs::read(&kept).unwrap(), b"a2");
    std::fs::remove_file(kept).unwrap();
    std::fs::write(r.tree.join("a.txt"), "a2").unwrap();
    assert_eq!(r.raw("PUT", "/files/mine.txt?message=mine", &owner, b"m".to_vec()).await.0, 200);
    assert_eq!(r.files(), map(&[("a.txt", "a1"), ("b.txt", "b1"), ("mine.txt", "m")]));
    assert_eq!(r.feed().await.len(), lines + 1, "the change that failed is not in the history");
    assert!(r.tidy());
    // The branch still holds the first round, and a second one goes on top.
    let expect = json!({"message": "again", "branch": "uploads/idea", "expect": {"a.txt": wabi_lore::etag_for_bytes(b"a2"), "c.txt": ""}});
    let (status, second) = r.send(&owner, expect, &[("a.txt", "a3")]).await;
    assert_eq!(status, 200, "{second}");
    assert_ne!(first["revision"], second["revision"]);
}

/// The server is ended in the middle. Here the change is dropped where it stands.
#[tokio::test]
async fn a_change_that_was_cut_off_is_undone_or_written_down() {
    let r = repo().await;
    let owner = r.w.person(r.w.owner);
    assert_eq!(r.send(&owner, json!({"message": "start"}), &[("a.txt", "a1"), ("b.txt", "b1")]).await.0, 200);
    let source = r.w.file("source");
    std::fs::write(&source, "of the admin").unwrap();
    let set = |message: &str| wabi_lore::ChangeSet {
        files: ["a.txt", "new/c.txt"].map(|path| wabi_lore::SetFile { path: path.into(), source: source.clone(), sha256: wabi_lore::etag_for_bytes(b"of the admin") }).into(),
        removals: vec!["b.txt".into()], expected: Default::default(), message: message.into(), author_id: r.w.admin as i64, branch: None,
    };

    std::fs::write(r.w.file("stuck"), "").unwrap();
    let (lore, number, cut_off) = (r.lore.clone(), r.number, set("cut off"));
    let change = tokio::spawn(async move { lore.change_set(number, cut_off).await.map(|_| ()) });
    while !r.w.file("reached").exists() { tokio::time::sleep(Duration::from_millis(10)).await; }
    change.abort();
    let _ = change.await;
    std::fs::remove_file(r.w.file("stuck")).unwrap();
    std::fs::write(r.tree.join("new/.wabi-publish-cut-off"), "half a file").unwrap();
    assert_eq!(r.files()["a.txt"], "of the admin", "nothing was in the middle of anything");
    assert_eq!(r.raw("PUT", "/files/mine.txt?message=mine", &owner, b"m".to_vec()).await.0, 200);
    assert_eq!(r.files(), map(&[("a.txt", "a1"), ("b.txt", "b1"), ("mine.txt", "m")]));
    assert_eq!(r.feed().await.last().unwrap().0, "mine.txt");
    assert!(!r.tree.join("new").exists());
    assert!(r.tidy());

    // Committed, and the server ended before it was written down: the next change does that,
    // under the name of the person who made it.
    let made = r.lore.change_set(r.number, set("nobody was told")).await.unwrap();
    assert_eq!(r.raw("PUT", "/files/mine.txt?message=mine", &owner, b"m2".to_vec()).await.0, 200);
    let feed = r.feed().await;
    let late: Vec<_> = feed.iter().filter(|line| line.2 == made.revision).map(|line| (line.0.as_str(), line.1.as_str(), line.3)).collect();
    let by = r.w.admin;
    assert_eq!(late, [("a.txt", "upload", by), ("new/c.txt", "upload", by), ("b.txt", "delete", by)]);
    assert_eq!(feed.last().unwrap().0, "mine.txt");
    assert!(r.tidy());
}

#[tokio::test]
async fn a_change_for_review_touches_nothing_that_others_work_with() {
    let r = repo().await;
    let owner = r.w.person(r.w.owner);
    let start = [("a.txt", "a1"), ("b.txt", "b1")];
    assert_eq!(r.send(&owner, json!({"message": "start"}), &start).await.0, 200);
    // A connect token may send for review. It still lands nothing.
    let (_, minted) = r.w.call(Method::POST, &format!("{}/connect-tokens", r.base), &owner, json!({"scopes": "write"})).await;
    let token = format!("Bearer {}", minted["token"].as_str().unwrap());
    let head = |message: &str| json!({"message": message, "branch": "uploads/one-idea", "remove": ["b.txt"]});
    let (status, sent) = r.send(&token, head("an idea"), &[("a.txt", "a2"), ("c.txt", "c1")]).await;
    assert_eq!((status, &sent["pendingReview"], &sent["reviewBranch"]), (200, &json!(true), &json!("uploads/one-idea")), "{sent}");
    assert_eq!(r.files(), map(&start));
    let branches = r.get("/branches").await;
    assert!(branches["branches"].as_array().unwrap().iter().any(|branch| branch["name"] == "main" && branch["is_current"] == true), "{branches}");
    assert!(branches.to_string().contains("uploads/one-idea"), "{branches}");
    let (status, words) = r.raw("GET", &format!("/files/c.txt?revision={}", sent["revision"].as_str().unwrap()), &token, Vec::new()).await;
    assert_eq!((status, words.as_slice()), (200, &b"c1"[..]));

    // The answer to a review goes on top of it.
    let (status, more) = r.send(&token, json!({"message": "after the review", "branch": "uploads/one-idea", "expect": {"c.txt": wabi_lore::etag_for_bytes(b"c1")}}), &[("c.txt", "c2")]).await;
    assert_eq!(status, 200, "{more}");
    assert_eq!(r.files(), map(&start));
    for (method, rest) in [("POST", "/review/uploads%2Fone-idea/approve"), ("POST", "/review/uploads%2Fone-idea/reject"), ("POST", "/branches/uploads%2Fone-idea/merge")] {
        assert_eq!(r.raw(method, rest, &token, Vec::new()).await.0, 401, "{rest}");
    }

    // A file that waits to be published would be lost on the way back from the branch.
    assert_eq!(r.raw("PUT", "/files/a.txt?stageOnly=true", &owner, b"waits".to_vec()).await.0, 200);
    assert_eq!(r.send(&token, json!({"message": "m", "branch": "uploads/other"}), &[("a.txt", "a3")]).await.0, 423);
    assert_eq!(r.files()["a.txt"], "waits");
    // One beside it goes its way, and the file still waits afterwards.
    assert_eq!(r.send(&owner, json!({"message": "beside it"}), &[("d.txt", "d")]).await.0, 200);
    let head_now = r.get("/manifest").await["headRevision"].as_str().unwrap().to_owned();
    assert!(!r.feed().await.iter().any(|line| line.0 == "a.txt" && line.2 == head_now));
    assert_eq!(r.raw("POST", "/snapshot", &owner, br#"{"message":"what waited"}"#.to_vec()).await.0, 200);
    assert_eq!(r.files()["a.txt"], "waits");
}

#[tokio::test]
async fn who_may_not_publish_may_still_send_for_review() {
    let r = repo().await;
    let owner = r.w.person(r.w.owner);
    assert_eq!(r.send(&owner, json!({"message": "start"}), &[("a.txt", "a1")]).await.0, 200);
    r.w.state.lore_roles.upsert(wabi_server::lore_roles::LoreRoleDef { id: "painter".into(), name: "painter".into(), description: String::new(), capabilities: vec!["lore.stage".into()] }).unwrap();
    role(&r.w, r.w.hana, "painter").await;
    let hana = r.w.person(r.w.hana);
    assert_eq!(r.send(&hana, json!({"message": "m"}), &[("a.txt", "a2")]).await.0, 403);
    assert_eq!(r.send(&hana, json!({"message": "m", "branch": "uploads/hana"}), &[("a.txt", "a2")]).await.0, 200);
    let stranger = r.w.person(r.w.milo);
    assert_eq!(r.send(&stranger, json!({"message": "m", "branch": "uploads/milo"}), &[("a.txt", "a2")]).await.0, 403);
    assert_eq!(r.files(), map(&[("a.txt", "a1")]));
}

/// Answer 14: in an Announcement channel only staff change anything, whatever Lore role a member has.
#[tokio::test]
async fn in_an_announcement_channel_only_staff_send_a_change() {
    let r = repo_in(ChannelKind::Announcement).await;
    let start: &[(&str, &str)] = &[("a.txt", "a1"), ("b.txt", "b1")];
    assert_eq!(r.send(&r.w.person(r.w.owner), json!({"message": "start"}), start).await.0, 200);
    r.w.state.lore_roles.upsert(wabi_server::lore_roles::LoreRoleDef { id: "maker".into(), name: "maker".into(), description: String::new(), capabilities: vec!["lore.stage".into(), "lore.commit".into()] }).unwrap();
    role(&r.w, r.w.hana, "maker").await;
    let hana = r.w.person(r.w.hana);
    let tries: [(Value, &[(&str, &str)]); 3] = [
        (json!({"message": "m"}), &[("a.txt", "a2")]),
        (json!({"message": "m", "remove": ["b.txt"]}), &[]),
        (json!({"message": "m", "branch": "uploads/hana"}), &[("a.txt", "a2")]),
    ];
    for (head, files) in tries {
        let (status, said) = r.send(&hana, head.clone(), files).await;
        assert_eq!(status, 403, "{head}: {said}");
        assert!(said.to_string().contains("announcement channels"), "{head}: {said}");
    }
    assert_eq!(r.files(), map(start));
}

/// R014.20: each deletion took the place of the one before in the history.
#[tokio::test]
async fn two_deletions_are_two_lines_in_the_history() {
    let r = repo().await;
    let owner = r.w.person(r.w.owner);
    assert_eq!(r.send(&owner, json!({"message": "start"}), &[("a.txt", "a"), ("b.txt", "b"), ("c.txt", "c")]).await.0, 200);
    for name in ["a", "b"] {
        assert_eq!(r.raw("DELETE", &format!("/files/{name}.txt"), &owner, format!(r#"{{"message":"without {name}"}}"#).into_bytes()).await.0, 200);
    }
    let history = r.get("/history").await;
    for name in ["without a", "without b"] {
        assert!(history.as_array().unwrap().iter().any(|line| line["message"] == name && line["hash"].as_str().is_some_and(|hash| !hash.is_empty())), "{history}");
    }
    assert_ne!(r.get("/manifest").await["headRevision"], "");
    // Newest first. The store has them in the order of their revision ids.
    for n in 0..6 {
        assert_eq!(r.send(&owner, json!({"message": format!("step {n}")}), &[("c.txt", &format!("c{n}"))]).await.0, 200);
    }
    let words = |list: &Value| list.as_array().unwrap().iter().map(|line| line["message"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let steps = ["step 5", "step 4", "step 3", "step 2", "step 1", "step 0"];
    assert_eq!(words(&r.get("/history").await), [&steps[..], &["without b", "without a", "start"]].concat());
    let file = r.get("/history/c.txt").await;
    assert_eq!(words(&file), steps);
    assert!(file.as_array().unwrap().iter().all(|line| line["timestamp"].as_i64().is_some_and(|at| at > 1_700_000_000_000)), "{file}");
}
