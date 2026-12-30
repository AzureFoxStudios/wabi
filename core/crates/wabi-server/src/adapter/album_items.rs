//! What puts an item in an album, covers one that is there as a spoiler, and changes its words.
use super::*;
use wabidb::projections::album_items::{encode_record, AlbumItemRecord, AlbumItemsProjection};

/// An item somebody puts in an album.
pub struct NewItem<'a> {
    pub url: &'a str,
    pub name: &'a str,
    pub caption: Option<&'a str>,
    pub size: Option<i64>,
    pub mime: Option<&'a str>,
    /// Shown covered until somebody clicks it.
    pub spoiler: bool,
}

impl WdbAdapter {
    /// Add an item to an album. Returns its id.
    pub async fn add_album_item(&self, album_id: &str, item: NewItem<'_>, user_id: u64) -> Result<String> {
        let _writing = self.album_item_write.lock().await;
        let room_id = self.album_parent_room_id(album_id, "add_item")?;
        let others = AlbumItemsProjection::list_items(self.engine.projection_state(), album_id, false)?;
        let record = AlbumItemRecord {
            item_id: String::new(),
            album_id: album_id.to_string(),
            url: item.url.to_string(),
            name: crate::upload_uses::plain_upload_text(item.name),
            size: item.size,
            mime: item.mime.map(String::from),
            caption: item.caption.map(crate::upload_uses::plain_upload_text),
            sort_order: album_order::place_for_new(&others),
            created_at_micros: now_micros(),
            is_deleted: false,
            added_by_user_id: Some(user_id),
            is_spoiler: item.spoiler,
        };
        let seq = self.write_album_item(&room_id, user_id, "add_item", "album_item_added", &record).await?;
        Ok(format!("item_{seq:x}"))
    }

    /// Cover an item as a spoiler or uncover it. `false` when the album does not
    /// hold it; nothing is written when it is that way already.
    pub async fn set_album_item_spoiler(&self, album_id: &str, item_id: &str, spoiler: bool, user_id: u64) -> Result<bool> {
        // Every write of an item stores its whole record, so none may come between.
        let _writing = self.album_item_write.lock().await;
        let room_id = self.album_parent_room_id(album_id, "set_album_item_spoiler")?;
        let found = AlbumItemsProjection::get_item(self.engine.projection_state(), album_id, item_id)?;
        let Some(record) = found.filter(|item| !item.is_deleted) else { return Ok(false) };
        if record.is_spoiler != spoiler {
            let record = AlbumItemRecord { is_spoiler: spoiler, ..record };
            self.write_album_item(&room_id, user_id, "set_album_item_spoiler", "album_item_updated", &record).await?;
        }
        Ok(true)
    }

    /// Give an item another name and caption. `false` when the album does not hold it; nothing is
    /// written when it has these words already.
    pub async fn set_album_item_words(&self, album_id: &str, item_id: &str, name: &str, caption: Option<&str>, user_id: u64) -> Result<bool> {
        // Every write of an item stores its whole record, so none may come between.
        let _writing = self.album_item_write.lock().await;
        let room_id = self.album_parent_room_id(album_id, "set_album_item_words")?;
        let found = AlbumItemsProjection::get_item(self.engine.projection_state(), album_id, item_id)?;
        let Some(record) = found.filter(|item| !item.is_deleted) else { return Ok(false) };
        let name = crate::upload_uses::plain_upload_text(name);
        let caption = caption.map(crate::upload_uses::plain_upload_text);
        if record.name != name || record.caption != caption {
            let record = AlbumItemRecord { name, caption, ..record };
            self.write_album_item(&room_id, user_id, "set_album_item_words", "album_item_updated", &record).await?;
        }
        Ok(true)
    }

    async fn write_album_item(&self, room_id: &str, user_id: u64, command: &str, event: &str, record: &AlbumItemRecord) -> Result<u64> {
        self.run_room(
            room_id, user_id, command, format!("album_items:{}", record.album_id), event, 6, encode_record(record), true, None,
        )
        .await
    }
}
