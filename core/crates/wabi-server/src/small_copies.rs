//! Small copies of photos, for the message list.
//!
//! A photo is sent and stored at full size. The app that sends it also makes a small copy, and the
//! list shows that one until somebody opens the photo. The server makes none itself: it has nothing
//! that reads pictures, and in an encrypted chat it could not.
//!
//! A small copy is no upload of its own. It lies at `<uploads>/.small/` beside its photo and is asked
//! for under the photo's own address with `size=small` behind it. So whatever decides about the photo
//! decides about the copy too, because it is the same decision: the sign-in, a signed link, the
//! closing of a deleted message's files (410). Wherever a photo's bytes are erased its copy goes too
//! (`remove`), and what a stop in between left behind goes at the next start (`forget_erased`).
//!
//! Which photos have one is read from the folder at the start and kept in memory. No stored record
//! says it: a server from before small copies ignores the folder and shows the photos themselves.
//!
//! The name in the folder is `<width>x<height>.<kind>.<name of the photo>`.

use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
    sync::{PoisonError, RwLock},
};

use serde_json::{json, Value};

use crate::upload_registry::sync_upload_directory;

/// What stands behind the address of a photo to ask for its small copy, always at the very end.
const QUERY: &str = "size=small";
const DIR: &str = ".small";
/// What the app makes is around 100 KB. An encrypted copy is a few bytes longer than what is in it.
pub const MAX_BYTES: usize = 512 * 1024;
const MAX_EDGE: u32 = 2048;
const UNFINISHED: &str = "unfinished-";

/// The query without the wish for the small copy, and whether it was there.
pub fn split_query(query: &str) -> (&str, bool) {
    match query.strip_suffix(QUERY) {
        Some("") => ("", true),
        Some(rest) if rest.ends_with('&') => (&rest[..rest.len() - 1], true),
        _ => (query, false),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Webp,
    Jpeg,
    /// Of an encrypted chat: the server cannot read it, and says nothing about its size.
    Sealed,
}

impl Kind {
    const ALL: [Self; 3] = [Self::Webp, Self::Jpeg, Self::Sealed];

    fn word(self) -> &'static str {
        match self {
            Self::Webp => "webp",
            Self::Jpeg => "jpg",
            Self::Sealed => "sealed",
        }
    }

    pub fn mime(self) -> &'static str {
        match self {
            Self::Webp => "image/webp",
            Self::Jpeg => "image/jpeg",
            Self::Sealed => "application/octet-stream",
        }
    }

    /// By the first bytes, whatever the sender calls it.
    pub fn of_picture(bytes: &[u8]) -> Option<Self> {
        if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            Some(Self::Jpeg)
        } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP".as_slice()) {
            Some(Self::Webp)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SmallCopy {
    pub kind: Kind,
    /// So that the list can keep its room. As the sender's app says; 0 for an encrypted one.
    pub width: u32,
    pub height: u32,
}

impl SmallCopy {
    pub fn new(kind: Kind, width: u32, height: u32) -> Option<Self> {
        // These become part of a file name, so what is kept is taken from the allowed sizes.
        let allowed = |asked: u32| (1..=MAX_EDGE).find(|edge| *edge == asked);
        match kind {
            Kind::Sealed => Some(Self { kind, width: 0, height: 0 }),
            _ => Some(Self { kind, width: allowed(width)?, height: allowed(height)? }),
        }
    }

    fn file_name(&self, photo: &str) -> String {
        format!("{}x{}.{}.{photo}", self.width, self.height, self.kind.word())
    }

    fn read_name(file_name: &str) -> Option<(Self, &str)> {
        let mut parts = file_name.splitn(3, '.');
        let (width, height) = parts.next()?.split_once('x')?;
        let word = parts.next()?;
        let photo = parts.next().filter(|photo| !photo.is_empty())?;
        let kind = Kind::ALL.into_iter().find(|kind| kind.word() == word)?;
        let copy = Self::new(kind, width.parse().ok()?, height.parse().ok()?)?;
        (copy.file_name(photo) == file_name).then_some((copy, photo))
    }
}

pub struct SmallCopies {
    folder: PathBuf,
    /// By the name of the photo.
    known: RwLock<HashMap<String, SmallCopy>>,
    /// One is saved or removed at a time. Whoever saves asks with this held whether the photo is
    /// still open: one that is closed before is refused, one that is erased later takes it along.
    changing: tokio::sync::Mutex<()>,
}

impl SmallCopies {
    /// A folder that cannot be read costs only speed: the photos themselves are shown.
    pub fn open(uploads_dir: &Path) -> Self {
        let folder = uploads_dir.join(DIR);
        let known = Self::read(&folder).unwrap_or_else(|error| {
            tracing::warn!(%error, folder = %folder.display(), "the small copies of photos could not be read; chats show the photos at full size");
            HashMap::new()
        });
        Self { folder, known: RwLock::new(known), changing: Default::default() }
    }

    fn read(folder: &Path) -> io::Result<HashMap<String, SmallCopy>> {
        let mut known = HashMap::new();
        let entries = match std::fs::read_dir(folder) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(known),
            entries => entries?,
        };
        for entry in entries {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else { continue };
            if name.starts_with(UNFINISHED) {
                // Its upload ended with the server.
                let _ = std::fs::remove_file(entry.path());
            } else if let Some((copy, photo)) = SmallCopy::read_name(&name).filter(|_| entry.file_type().is_ok_and(|kind| kind.is_file())) {
                known.insert(photo.to_owned(), copy);
            }
        }
        Ok(known)
    }

    pub fn of(&self, photo: &str) -> Option<SmallCopy> {
        self.known.read().unwrap_or_else(PoisonError::into_inner).get(photo).copied()
    }

    pub fn path(&self, photo: &str, copy: &SmallCopy) -> PathBuf {
        self.folder.join(copy.file_name(photo))
    }

    pub async fn changing(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.changing.lock().await
    }

    /// Keep the small copy of a photo; the first one stays. The caller holds `changing`, and has
    /// asked since whether the photo is open.
    pub async fn save(&self, _changing: &tokio::sync::MutexGuard<'_, ()>, photo: &str, copy: SmallCopy, bytes: &[u8]) -> io::Result<()> {
        use tokio::io::AsyncWriteExt;
        if self.of(photo).is_some() {
            return Ok(());
        }
        tokio::fs::create_dir_all(&self.folder).await?;
        let unfinished = self.folder.join(format!("{UNFINISHED}{}", uuid::Uuid::new_v4()));
        let written = async {
            let mut file = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&unfinished).await?;
            file.write_all(bytes).await?;
            file.sync_all().await?;
            drop(file);
            tokio::fs::rename(&unfinished, self.path(photo, &copy)).await
        }
        .await;
        if let Err(error) = written {
            let _ = tokio::fs::remove_file(&unfinished).await;
            return Err(error);
        }
        self.known.write().unwrap_or_else(PoisonError::into_inner).insert(photo.to_owned(), copy);
        sync_upload_directory(&self.folder).await
    }

    /// Erase the small copy of a photo that is closed. Without one there is nothing to do.
    pub async fn remove(&self, photo: &str) -> io::Result<()> {
        let _one_at_a_time = self.changing().await;
        let Some(copy) = self.of(photo) else { return Ok(()) };
        match tokio::fs::remove_file(self.path(photo, &copy)).await {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        sync_upload_directory(&self.folder).await?;
        self.known.write().unwrap_or_else(PoisonError::into_inner).remove(photo);
        Ok(())
    }

    /// At a start: copies whose photo is closed for good and no longer on the disk. The server
    /// stopped between the two.
    pub async fn forget_erased(&self, uploads_dir: &Path, closed_for_good: impl Fn(&str) -> bool) {
        let photos: Vec<String> = self.known.read().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect();
        for photo in photos {
            let gone = closed_for_good(&photo) && matches!(tokio::fs::try_exists(uploads_dir.join(&photo)).await, Ok(false));
            if !gone {
                continue;
            }
            if let Err(error) = self.remove(&photo).await {
                tracing::warn!(%error, file = %photo, "the small copy of an erased photo could not be erased; it is tried again at the next start");
            }
        }
    }

    /// Say beside each file of a readable message whether it has a small copy. What the sender's app
    /// says about it does not count.
    pub fn mark(&self, message: &mut Value) {
        self.mark_file(message);
        if let Some(files) = message.get_mut("files").and_then(Value::as_array_mut) {
            files.iter_mut().for_each(|file| self.mark_file(file));
        }
    }

    fn mark_file(&self, file: &mut Value) {
        let copy = ["fileUrl", "file_url"].iter()
            .find_map(|key| file.get(key).and_then(Value::as_str))
            .and_then(crate::upload_uses::upload_name)
            .and_then(|name| self.of(name))
            .filter(|copy| copy.kind != Kind::Sealed);
        let Some(fields) = file.as_object_mut() else { return };
        match copy {
            Some(copy) => fields.insert("smallCopy".into(), json!({ "width": copy.width, "height": copy.height })),
            None => fields.remove("smallCopy"),
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PHOTO: &str = "0b7c1f5e-0000-4000-8000-000000000001.jpg";

    fn webp() -> SmallCopy {
        SmallCopy::new(Kind::Webp, 960, 640).unwrap()
    }

    #[test]
    fn only_the_end_of_a_query_asks_for_the_small_copy() {
        for (query, rest) in [("size=small", ""), ("lk=0&size=small", "lk=0"), ("lk=1&ls=ab&size=small", "lk=1&ls=ab")] {
            assert_eq!(split_query(query), (rest, true), "{query}");
        }
        for query in ["", "lk=0", "size=small&lk=0", "asize=small", "lk=0size=small", "size=smaller"] {
            assert_eq!(split_query(query), (query, false), "{query}");
        }
    }

    #[test]
    fn a_name_in_the_folder_says_everything_and_no_other_name_counts() {
        let sealed = SmallCopy::new(Kind::Sealed, 960, 640).unwrap();
        assert_eq!((sealed.width, sealed.height), (0, 0), "the server is not told the size of an encrypted photo");
        for copy in [webp(), SmallCopy::new(Kind::Jpeg, 1, 2048).unwrap(), sealed] {
            assert_eq!(SmallCopy::read_name(&copy.file_name(PHOTO)), Some((copy, PHOTO)));
        }
        for other in ["", "a.png", "960x640.webp", "960x640.webp.", "0x640.webp.a.jpg", "960x9999.webp.a.jpg", "0960x640.webp.a.jpg", "960x640.png.a.jpg", "9x6.sealed.a"] {
            assert_eq!(SmallCopy::read_name(other), None, "{other}");
        }
    }

    #[test]
    fn a_picture_is_known_by_its_bytes() {
        assert_eq!(Kind::of_picture(b"RIFF\0\0\0\0WEBPVP8 "), Some(Kind::Webp));
        assert_eq!(Kind::of_picture(&[0xFF, 0xD8, 0xFF, 0xE0]), Some(Kind::Jpeg));
        for other in [b"".as_slice(), b"RIFF", b"RIFF\0\0\0\0WAVE", b"<svg xmlns", b"\x89PNG\r\n\x1a\n"] {
            assert_eq!(Kind::of_picture(other), None);
        }
    }

    #[tokio::test]
    async fn a_copy_is_there_after_a_restart_and_goes_with_its_photo() {
        let dir = tempfile::tempdir().unwrap();
        let copies = SmallCopies::open(dir.path());
        assert!(!dir.path().join(DIR).exists(), "nothing is made before it is needed");
        copies.save(&copies.changing().await, PHOTO, webp(), b"first").await.unwrap();
        copies.save(&copies.changing().await, PHOTO, SmallCopy::new(Kind::Jpeg, 1, 1).unwrap(), b"second").await.unwrap();
        assert_eq!(copies.of(PHOTO), Some(webp()), "the first one stays");
        std::fs::write(dir.path().join(DIR).join(format!("{UNFINISHED}1")), b"half").unwrap();

        let copies = SmallCopies::open(dir.path());
        assert_eq!(std::fs::read(copies.path(PHOTO, &copies.of(PHOTO).unwrap())).unwrap(), b"first");
        assert_eq!(std::fs::read_dir(dir.path().join(DIR)).unwrap().count(), 1, "what was not finished is gone");
        copies.remove(PHOTO).await.unwrap();
        copies.remove(PHOTO).await.unwrap();
        assert_eq!(copies.of(PHOTO), None);
        assert_eq!(std::fs::read_dir(dir.path().join(DIR)).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn a_start_erases_only_copies_whose_photo_was_erased() {
        let dir = tempfile::tempdir().unwrap();
        let copies = SmallCopies::open(dir.path());
        for photo in ["erased.jpg", "closed.jpg", "lost.jpg"] {
            copies.save(&copies.changing().await, photo, webp(), b"small").await.unwrap();
        }
        std::fs::write(dir.path().join("closed.jpg"), b"photo").unwrap();
        copies.forget_erased(dir.path(), |photo| photo != "lost.jpg").await;
        let left = ["erased.jpg", "closed.jpg", "lost.jpg"].map(|photo| copies.of(photo).is_some());
        assert_eq!(left, [false, true, true]);
    }

    #[tokio::test]
    async fn a_message_says_only_what_the_server_knows() {
        let dir = tempfile::tempdir().unwrap();
        let copies = SmallCopies::open(dir.path());
        copies.save(&copies.changing().await, "a.jpg", webp(), b"small").await.unwrap();
        copies.save(&copies.changing().await, "s.wabi", SmallCopy::new(Kind::Sealed, 0, 0).unwrap(), b"small").await.unwrap();
        let size = json!({ "width": 960, "height": 640 });
        let mut message = json!({ "fileUrl": "/uploads/a.jpg", "files": [
            { "fileUrl": "/uploads/a.jpg" }, { "fileUrl": "/uploads/b.jpg", "smallCopy": size }, { "fileUrl": "/uploads/s.wabi" }, 7,
        ] });
        copies.mark(&mut message);
        assert_eq!(message, json!({ "fileUrl": "/uploads/a.jpg", "smallCopy": size, "files": [
            { "fileUrl": "/uploads/a.jpg", "smallCopy": size }, { "fileUrl": "/uploads/b.jpg" }, { "fileUrl": "/uploads/s.wabi" }, 7,
        ] }));
        let mut words = json!({ "text": "hi", "files": null });
        copies.mark(&mut words);
        assert_eq!(words, json!({ "text": "hi", "files": null }));
    }
}
