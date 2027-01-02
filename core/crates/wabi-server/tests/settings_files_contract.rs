//! A server that is stopped at a bad moment starts again: settings files are
//! replaced whole, and the first upload leaves nothing that blocks a start.
//! GOOD TEST. Caught: a new server that was stopped during its first upload did not start again.
//!   Fixed in 87e5e7d5d.
use std::{io::Read, path::Path};
use wabi_server::{
    addon_switches::AddonSwitches,
    blobs::BlobRegistry,
    media::MediaRoomRegistry,
    upload_registry::{UploadKind, UploadRegistry},
};
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
#[allow(dead_code)]
mod private_chat_server;
use axum::http::StatusCode;
use private_chat_server::Server;
use serde_json::json;

/// Whoever has the old file open still reads all of it after a save: the save put
/// a new file in its place. A save over the old file empties it first, and a stop
/// at that moment leaves half a file.
struct Before(std::fs::File, String);

impl Before {
    fn of(path: &Path) -> Self {
        // Longer than what the save writes, and not as private as it should be.
        let mut text = std::fs::read_to_string(path).unwrap();
        text.push_str(&" ".repeat(4096));
        std::fs::write(path, &text).unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o644)).unwrap();
        Self(std::fs::File::open(path).unwrap(), text)
    }
    fn problem(mut self, path: &Path) -> Option<String> {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        let mut old = String::new();
        self.0.read_to_string(&mut old).unwrap();
        if old != self.1 {
            return Some(format!("{name}: written straight over the old file"));
        }
        #[cfg(unix)]
        if std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(path).unwrap().permissions()) & 0o777 != 0o600 {
            return Some(format!("{name}: not private"));
        }
        let files: Vec<_> = std::fs::read_dir(path.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        files.iter().find(|file| file.contains("tmp")).map(|left| format!("{name}: left {left} behind"))
    }
}

#[tokio::test]
async fn settings_files_are_replaced_whole_and_private() {
    let dir = tempfile::tempdir().unwrap();
    let mut problems = vec![];

    let data_dir = dir.path().to_str().unwrap();
    let mut switches = AddonSwitches::default();
    switches.set("lore", true);
    switches.save(data_dir).unwrap();
    let path = AddonSwitches::path(data_dir);
    let before = Before::of(&path);
    switches.set("steam", false);
    switches.save(data_dir).unwrap();
    problems.extend(before.problem(&path));
    assert_eq!(AddonSwitches::load(data_dir).get("steam"), Some(false));

    let path = dir.path().join("media_rooms.json");
    let rooms = MediaRoomRegistry::new_persistent(dir.path());
    rooms.create_room("a".into(), 4).await.unwrap();
    let before = Before::of(&path);
    rooms.create_room("b".into(), 4).await.unwrap();
    problems.extend(before.problem(&path));
    assert_eq!(MediaRoomRegistry::new_persistent(dir.path()).list_rooms().await.len(), 2);

    let path = dir.path().join("blob_registry.json");
    let blobs = BlobRegistry::new_persistent(dir.path());
    let one = blobs.store_blob(b"one", "1".into(), "text/plain".into(), None, None, None, None).await.unwrap();
    let before = Before::of(&path);
    blobs.store_blob(b"two", "2".into(), "text/plain".into(), None, None, None, None).await.unwrap();
    problems.extend(before.problem(&path));
    assert!(BlobRegistry::new_persistent(dir.path()).get_meta(&one.hash).await.is_some());

    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// The bytes of a first upload are on the disk before anything says whose they are.
#[tokio::test]
async fn a_server_stopped_during_its_first_upload_starts_again() {
    let s = Server::start().await;
    let (status, begun) = s.call("POST", "/upload/resumable/init", s.anna, serde_json::json!({
        "fileName": "first.txt", "fileSize": 5, "mimeType": "text/plain", "channelId": ""})).await;
    assert_eq!(status, axum::http::StatusCode::OK, "{begun}");
    // Stopped here. A second server starts on a copy of the disk.
    let uploads = s.file("uploads");
    let start = || UploadRegistry::new_for_authority(s.dir.path(), &uploads);
    start().expect("the next start");
    s.after_a_crash().await;

    // A lost or damaged registry is still not an empty one.
    let path = s.file("upload_registry.json");
    let whole = std::fs::read(&path).unwrap();
    for damaged in [&whole[..whole.len() / 2], b"", b"null", b"[]"] {
        std::fs::write(&path, damaged).unwrap();
        assert!(start().is_err(), "{:?}", String::from_utf8_lossy(damaged));
    }
    std::fs::remove_file(&path).unwrap();
    assert!(start().is_err(), "no registry beside files");
}

/// The same for a picture, which is sent in one piece.
#[tokio::test]
async fn a_server_stopped_while_it_takes_its_first_picture_starts_again() {
    use sha2::Digest;
    let s = Server::start().await;
    let uploads = s.file("uploads");
    // Other bytes under the name it will use end the upload right after its first step.
    std::fs::create_dir_all(uploads.join(".tmp")).unwrap();
    let staged = format!("registry-{}", hex::encode(sha2::Sha256::digest(b"p.png")));
    std::fs::write(uploads.join(".tmp").join(staged), b"other bytes").unwrap();
    s.state.upload_registry.publish_bytes(&uploads, s.state.wdb.engine(), "p.png", "p.png", None, None, None, UploadKind::Avatar, b"p")
        .await.unwrap_err();
    UploadRegistry::new_for_authority(s.dir.path(), &uploads).expect("the next start");
}

const DAMAGED: [&str; 4] = [r#"{"switches":{"steam":fal"#, "", "[]", "null"];
const LISTS: [&str; 4] = ["addons.json", "media_rooms.json", "media_nodes.json", "blob_registry.json"];

/// A list that cannot be read is not an empty one: it switches nothing on, stays
/// as it is for whoever repairs it, and calls go on meanwhile.
#[tokio::test]
async fn a_damaged_list_switches_nothing_on_and_is_not_written_over() {
    for damaged in DAMAGED {
        let dir = tempfile::tempdir().unwrap();
        for name in LISTS {
            std::fs::write(dir.path().join(name), damaged).unwrap();
        }
        let kept = |name: &str| std::fs::read(dir.path().join(name)).unwrap() == damaged.as_bytes();

        let switches = AddonSwitches::load(dir.path().to_str().unwrap());
        assert!(!switches.resolve("an-add-on-that-is-usually-on", None, true), "{damaged:?}");

        // A call still gets its room, and finds it again.
        let rooms = MediaRoomRegistry::new_persistent(dir.path());
        let room = rooms.create_room("a".into(), 4).await.unwrap();
        rooms.assign_room(&room.room_id, "helper", None).await.unwrap();
        assert_eq!(rooms.find_by_channel("a").await.unwrap().room_id, room.room_id);
        assert!(kept("media_rooms.json"), "media_rooms.json {damaged:?}");

        // A file is not taken when its label would be gone after a restart.
        let blobs = BlobRegistry::new_persistent(dir.path());
        assert!(blobs.store_blob(b"one", "1".into(), "text/plain".into(), None, None, None, None).await.is_err(), "{damaged:?}");
        assert!(kept("blob_registry.json"), "blob_registry.json {damaged:?}");
        assert!(!dir.path().join("blobs").exists());
    }
}

#[tokio::test]
async fn an_admin_sees_damaged_lists_and_the_owner_is_not_locked_out() {
    let s = Server::start().await;
    assert_eq!(s.call("POST", "/addons/steam/switch", s.owner, json!({"enabled": true})).await.0, StatusCode::OK);
    assert_eq!(s.get("/admin/server-rules", s.admin).await.1["unreadableFiles"], json!([]));
    for name in LISTS {
        std::fs::write(s.file(name), "half a fi").unwrap();
    }
    let s = s.after_a_crash().await;
    let (status, rules) = s.get("/admin/server-rules", s.admin).await;
    assert_eq!((status, &rules["unreadableFiles"]), (StatusCode::OK, &json!(LISTS)));
    let steam = |addons: serde_json::Value| addons["addons"].as_array().unwrap().iter().find(|addon| addon["id"] == "steam").unwrap()["enabled"] == true;
    assert!(!steam(s.get("/addons", s.owner).await.1));

    // The owner's own click counts. What was in the file is kept beside it.
    assert_eq!(s.call("POST", "/addons/steam/switch", s.owner, json!({"enabled": true})).await.0, StatusCode::OK);
    assert!(steam(s.get("/addons", s.owner).await.1));
    let copies: Vec<_> = std::fs::read_dir(s.dir.path()).unwrap().map(|entry| entry.unwrap().path())
        .filter(|path| path.to_string_lossy().contains("addons.json.damaged-")).collect();
    assert_eq!(copies.len(), 1);
    assert_eq!(std::fs::read(&copies[0]).unwrap(), b"half a fi");
    assert_eq!(s.get("/admin/server-rules", s.admin).await.1["unreadableFiles"], json!(LISTS[1..]));
    let s = s.after_a_crash().await;
    assert!(steam(s.get("/addons", s.owner).await.1));
}

/// A switch that could not be saved did not happen.
#[tokio::test]
async fn a_switch_that_is_not_saved_is_not_on() {
    let s = Server::start().await;
    std::fs::create_dir(s.file("addons.json")).unwrap();
    assert!(s.state.set_addon_enabled("steam", true).await.is_err());
    assert!(!s.state.addon_enabled("steam", None, false).await);
}

/// Whoever repairs or removes the damaged list while the server runs is not in the way
/// of a switch in the app, and loses nothing by it.
#[tokio::test]
async fn a_list_repaired_while_the_server_runs_is_used_at_the_next_switch() {
    for repaired in [Some(r#"{"switches":{"steam":true}}"#), None] {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_str().unwrap();
        let path = AddonSwitches::path(data_dir);
        std::fs::write(&path, "half a fi").unwrap();
        let mut switches = AddonSwitches::load(data_dir);
        match repaired {
            Some(text) => std::fs::write(&path, text).unwrap(),
            None => std::fs::remove_file(&path).unwrap(),
        }
        switches.switch(data_dir, "game-sync", true).unwrap();
        for now in [&switches, &AddonSwitches::load(data_dir)] {
            assert_eq!((now.get("steam"), now.get("game-sync")), (repaired.map(|_| true), Some(true)));
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "nothing damaged is kept: there was nothing");
    }
}

/// An open app doesn't ask by the clock whether an add-on was switched: it is told, without a value.
#[tokio::test(flavor = "multi_thread")]
async fn switching_an_addon_tells_every_app() {
    let server = Server::start().await;
    let mut anna = server.socket(server.anna).await;
    for on in [true, false] {
        let (status, answer) = server.call("POST", "/addons/project-workers/switch", server.owner, json!({"enabled": on})).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(anna.first(&["addons-updated"]).await.1, json!({}));
    }
}
