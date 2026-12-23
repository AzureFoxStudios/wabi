//! A server that is stopped at a bad moment starts again: settings files are
//! replaced whole, and the first upload leaves nothing that blocks a start.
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
use private_chat_server::Server;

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
