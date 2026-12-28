use crate::engine::locks::ProjectionState;
use crate::format::versioned::{self, RecordFormat};
use crate::error::Result;
use crate::projections::codec::RecordCodec;
use crate::projections::handler::{DurableEvent, Projection};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AlbumItemRecord {
    pub item_id: String,
    pub album_id: String,
    pub url: String,
    pub name: String,
    pub size: Option<i64>,
    pub mime: Option<String>,
    pub caption: Option<String>,
    pub sort_order: i64,
    pub created_at_micros: i64,
    pub is_deleted: bool,
    /// The account that added the item. `None` for an item stored before this
    /// was recorded (record version 1).
    pub added_by_user_id: Option<u64>,
    /// The picture stays covered until somebody clicks it.
    pub is_spoiler: bool,
}

/// Version 1 of the record: every field but who added the item. Items stored
/// before version 2 have this layout, so it never changes.
#[derive(Serialize, Deserialize)]
struct AlbumItemRecordV1 {
    item_id: String,
    album_id: String,
    url: String,
    name: String,
    size: Option<i64>,
    mime: Option<String>,
    caption: Option<String>,
    sort_order: i64,
    created_at_micros: i64,
    is_deleted: bool,
}

impl From<AlbumItemRecordV1> for AlbumItemRecord {
    fn from(v1: AlbumItemRecordV1) -> Self {
        Self {
            item_id: v1.item_id,
            album_id: v1.album_id,
            url: v1.url,
            name: v1.name,
            size: v1.size,
            mime: v1.mime,
            caption: v1.caption,
            sort_order: v1.sort_order,
            created_at_micros: v1.created_at_micros,
            is_deleted: v1.is_deleted,
            added_by_user_id: None,
            is_spoiler: false,
        }
    }
}

impl From<&AlbumItemRecord> for AlbumItemRecordV1 {
    fn from(r: &AlbumItemRecord) -> Self {
        Self {
            item_id: r.item_id.clone(),
            album_id: r.album_id.clone(),
            url: r.url.clone(),
            name: r.name.clone(),
            size: r.size,
            mime: r.mime.clone(),
            caption: r.caption.clone(),
            sort_order: r.sort_order,
            created_at_micros: r.created_at_micros,
            is_deleted: r.is_deleted,
        }
    }
}

/// Version 2: version 1, then who added the item. Stored items have this
/// layout, so it never changes. Postcard writes a nested struct as its fields.
#[derive(Serialize, Deserialize)]
struct AlbumItemRecordV2 {
    item: AlbumItemRecordV1,
    added_by_user_id: Option<u64>,
}

impl From<AlbumItemRecordV2> for AlbumItemRecord {
    fn from(v2: AlbumItemRecordV2) -> Self {
        Self { added_by_user_id: v2.added_by_user_id, ..v2.item.into() }
    }
}

impl From<&AlbumItemRecord> for AlbumItemRecordV2 {
    fn from(r: &AlbumItemRecord) -> Self {
        Self { item: r.into(), added_by_user_id: r.added_by_user_id }
    }
}

impl RecordCodec for AlbumItemRecord {
    fn codec_name() -> &'static str {
        "album_items"
    }

    fn encode(&self) -> Vec<u8> {
        encode_record(self)
    }

    fn decode(buf: &[u8]) -> Result<Self> {
        decode_record(buf)
    }
}

/// Versioned durable layout of [`AlbumItemRecord`]; see `format::versioned`.
const FORMAT: RecordFormat = RecordFormat::new(*b"ALIT", "album_item projection");

/// The oldest version that holds everything the item says: 3 for a spoiler, else
/// 2 when it says who added it, else 1. An item stored before a version keeps
/// its bytes when a replay writes its row again, or when it is removed, and
/// builds from before version 3 read every item that is not a spoiler.
pub fn encode_record(r: &AlbumItemRecord) -> Vec<u8> {
    if r.is_spoiler {
        versioned::encode(&FORMAT, 3, r)
    } else if r.added_by_user_id.is_some() {
        versioned::encode(&FORMAT, 2, &AlbumItemRecordV2::from(r))
    } else {
        versioned::encode(&FORMAT, 1, &AlbumItemRecordV1::from(r))
    }
}

pub fn decode_record(buf: &[u8]) -> Result<AlbumItemRecord> {
    versioned::decode(
        &FORMAT,
        buf,
        |version, body| match version {
            1 => Some(versioned::payload::<AlbumItemRecordV1>(&FORMAT, body).map(Into::into)),
            2 => Some(versioned::payload::<AlbumItemRecordV2>(&FORMAT, body).map(Into::into)),
            3 => Some(versioned::payload(&FORMAT, body)),
            _ => None,
        },
        |raw| versioned::legacy_postcard::<AlbumItemRecordV1>(&FORMAT, raw).map(Into::into),
    )
}

pub fn encode_key(album_id: &str, item_id: &str) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(&(album_id.len() as u64).to_le_bytes());
    buf.extend_from_slice(album_id.as_bytes());
    buf.extend_from_slice(&(item_id.len() as u64).to_le_bytes());
    buf.extend_from_slice(item_id.as_bytes());
    buf
}

impl AlbumItemsProjection {
    /// Look up a single album item by its ID.
    pub fn get_item(state: &ProjectionState, album_id: &str, item_id: &str) -> Result<Option<AlbumItemRecord>> {
        let key = encode_key(album_id, item_id);
        match state.get("album_items", &key) {
            None => Ok(None),
            Some(bytes) => decode_record(&bytes).map(Some),
        }
    }

    /// List items in an album, ordered by sort_order. When `include_deleted`
    /// is false (the common case), soft-deleted records are filtered out.
    pub fn list_items(state: &ProjectionState, album_id: &str, include_deleted: bool) -> Result<Vec<AlbumItemRecord>> {
        let mut prefix = Vec::new();
        prefix.extend_from_slice(&(album_id.len() as u64).to_le_bytes());
        prefix.extend_from_slice(album_id.as_bytes());
        let mut results = Vec::new();
        state.prefix_scan("album_items", &prefix, |_key, value| {
            if let Ok(record) = decode_record(value) {
                if include_deleted || !record.is_deleted {
                    results.push(record);
                }
            }
        });
        results.sort_by_key(|r| r.sort_order);
        Ok(results)
    }

    /// Remove all soft-deleted records from the `album_items` index.
    pub fn compact(state: &ProjectionState) -> usize {
        state.compact_index("album_items", |_key, value| {
            decode_record(value)
                .ok()
                .map_or(false, |r| r.is_deleted)
        })
    }
}

pub struct AlbumItemsProjection;

impl Projection for AlbumItemsProjection {
    fn event_type(&self) -> &str {
        "album_item_added"
    }

    fn event_types(&self) -> Vec<&str> {
        vec!["album_item_added", "album_item_updated", "album_item_removed"]
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        match event.event_type.as_str() {
            "album_item_added" => self.apply_added(event, state),
            "album_item_updated" => self.apply_updated(event, state),
            "album_item_removed" => self.apply_removed(event, state),
            _ => Ok(()),
        }
    }
}

impl AlbumItemsProjection {
    fn apply_added(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let mut record: AlbumItemRecord = decode_record(&event.payload)?;
        record.item_id = format!("item_{:x}", event.commit_seq);
        let key = encode_key(&record.album_id, &record.item_id);
        let value = encode_record(&record);
        state.insert("album_items", key, value, event.commit_seq);
        Ok(())
    }

    fn apply_updated(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let record: AlbumItemRecord = decode_record(&event.payload)?;
        let key = encode_key(&record.album_id, &record.item_id);
        let value = encode_record(&record);
        state.insert("album_items", key, value, event.commit_seq);
        Ok(())
    }

    fn apply_removed(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let record: AlbumItemRecord = decode_record(&event.payload)?;
        let key = encode_key(&record.album_id, &record.item_id);
        let value = encode_record(&record);
        state.insert("album_items", key, value, event.commit_seq);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projections::handler::DispatchTable;
    use std::sync::Arc;

    fn sample_item() -> AlbumItemRecord {
        AlbumItemRecord {
            item_id: String::new(),
            album_id: "alb_01".into(),
            url: "https://cdn.example.com/photo.jpg".into(),
            name: "Sunset".into(),
            size: Some(1024000),
            mime: Some("image/jpeg".into()),
            caption: Some("Beautiful sunset".into()),
            sort_order: 0,
            created_at_micros: 1_000_000,
            is_deleted: false,
            added_by_user_id: None,
            is_spoiler: false,
        }
    }

    fn make_event(seq: u64, event_type: &str, record: &AlbumItemRecord) -> DurableEvent {
        DurableEvent {
            commit_seq: seq,
            stream_id: record.album_id.clone(),
            event_type: event_type.to_string(),
            payload: encode_record(record),
        }
    }

    #[test]
    fn encode_decode_roundtrip() {
        let r = sample_item();
        let buf = encode_record(&r);
        let decoded = decode_record(&buf).unwrap();
        assert_eq!(r, decoded);
    }

    #[test]
    fn event_type_returns_correct() {
        let proj = AlbumItemsProjection;
        assert_eq!(proj.event_type(), "album_item_added");
        assert!(proj.event_types().contains(&"album_item_updated"));
        assert!(proj.event_types().contains(&"album_item_removed"));
    }

    #[test]
    fn insert_and_lookup() {
        let state = ProjectionState::new();
        let proj = AlbumItemsProjection;
        let r = sample_item();
        let event = make_event(1, "album_item_added", &r);
        proj.apply(&event, &state).unwrap();
        let expected_id = format!("item_{:x}", event.commit_seq);
        let key = encode_key("alb_01", &expected_id);
        let stored = state.get("album_items", &key).unwrap();
        let decoded = decode_record(&stored).unwrap();
        assert_eq!(decoded.item_id, expected_id);
        assert_eq!(decoded.name, "Sunset");
    }

    #[test]
    fn dispatch_table_routes_item_events() {
        let table = DispatchTable::new(vec![Arc::new(AlbumItemsProjection)]).unwrap();
        let state = ProjectionState::new();
        let r = sample_item();
        let event = make_event(1, "album_item_added", &r);
        let handler = table.get("album_item_added").unwrap();
        handler.apply(&event, &state).unwrap();
        let expected_id = format!("item_{:x}", event.commit_seq);
        let key = encode_key("alb_01", &expected_id);
        assert!(state.get("album_items", &key).is_some());
    }

    #[test]
    fn updated_overwrites_record() {
        let state = ProjectionState::new();
        let proj = AlbumItemsProjection;
        let r = sample_item();
        let event = make_event(1, "album_item_added", &r);
        proj.apply(&event, &state).unwrap();
        let expected_id = format!("item_{:x}", event.commit_seq);
        let key = encode_key("alb_01", &expected_id);
        let stored = state.get("album_items", &key).unwrap();
        let mut stored_record = decode_record(&stored).unwrap();
        stored_record.caption = Some("Updated caption".into());
        let update_event = DurableEvent {
            commit_seq: 2,
            stream_id: "alb_01".into(),
            event_type: "album_item_updated".into(),
            payload: encode_record(&stored_record),
        };
        proj.apply(&update_event, &state).unwrap();
        let decoded = decode_record(&state.get("album_items", &key).unwrap()).unwrap();
        assert_eq!(decoded.caption, Some("Updated caption".into()));
    }

    #[test]
    fn remove_marks_deleted() {
        let state = ProjectionState::new();
        let proj = AlbumItemsProjection;
        let r = sample_item();
        let event = make_event(1, "album_item_added", &r);
        proj.apply(&event, &state).unwrap();
        let expected_id = format!("item_{:x}", event.commit_seq);
        let key = encode_key("alb_01", &expected_id);
        let stored = state.get("album_items", &key).unwrap();
        let mut stored_record = decode_record(&stored).unwrap();
        stored_record.is_deleted = true;
        let remove_event = DurableEvent {
            commit_seq: 2,
            stream_id: "alb_01".into(),
            event_type: "album_item_removed".into(),
            payload: encode_record(&stored_record),
        };
        proj.apply(&remove_event, &state).unwrap();
        let decoded = decode_record(&state.get("album_items", &key).unwrap()).unwrap();
        assert!(decoded.is_deleted);
    }

    #[test]
    fn typed_get_item_after_insert() {
        let state = ProjectionState::new();
        let proj = AlbumItemsProjection;
        let r = sample_item();
        let event = make_event(1, "album_item_added", &r);
        proj.apply(&event, &state).unwrap();
        let expected_id = format!("item_{:x}", event.commit_seq);
        let loaded = AlbumItemsProjection::get_item(&state, "alb_01", &expected_id).unwrap().unwrap();
        assert_eq!(loaded.item_id, expected_id);
    }

    #[test]
    fn typed_list_items_in_album() {
        let state = ProjectionState::new();
        let proj = AlbumItemsProjection;
        for seq in 1..=3 {
            let r = AlbumItemRecord {
                item_id: String::new(),
                album_id: "alb_01".into(),
                url: format!("https://cdn.example.com/photo_{seq}.jpg"),
                name: format!("Photo {seq}"),
                size: Some(seq * 1000),
                mime: Some("image/jpeg".into()),
                caption: None,
                sort_order: seq as i64,
                created_at_micros: seq as i64 * 1_000_000,
                is_deleted: false,
                added_by_user_id: None,
                is_spoiler: false,
            };
            proj.apply(&make_event(seq as u64, "album_item_added", &r), &state).unwrap();
        }
        let items = AlbumItemsProjection::list_items(&state, "alb_01", false).unwrap();
        assert_eq!(items.len(), 3);
    }

    #[test]
    fn list_items_filters_deleted() {
        let state = ProjectionState::new();
        let proj = AlbumItemsProjection;
        for seq in 1..=3 {
            let r = AlbumItemRecord {
                item_id: String::new(),
                album_id: "alb_01".into(),
                url: format!("https://cdn.example.com/photo_{seq}.jpg"),
                name: format!("Photo {seq}"),
                size: Some(seq * 1000),
                mime: Some("image/jpeg".into()),
                caption: None,
                sort_order: seq as i64,
                created_at_micros: seq as i64 * 1_000_000,
                is_deleted: false,
                added_by_user_id: None,
                is_spoiler: false,
            };
            proj.apply(&make_event(seq as u64, "album_item_added", &r), &state).unwrap();
        }
        let key = encode_key("alb_01", &format!("item_{:x}", 2));
        let stored = state.get("album_items", &key).unwrap();
        let mut deleted = decode_record(&stored).unwrap();
        deleted.is_deleted = true;
        proj.apply(&make_event(4, "album_item_removed", &deleted), &state).unwrap();

        let all = AlbumItemsProjection::list_items(&state, "alb_01", false).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|i| !i.is_deleted));

        let with_deleted = AlbumItemsProjection::list_items(&state, "alb_01", true).unwrap();
        assert_eq!(with_deleted.len(), 3);
        assert!(with_deleted.iter().any(|i| i.is_deleted));
    }

    #[test]
    fn compact_removes_deleted_items() {
        let state = ProjectionState::new();
        let proj = AlbumItemsProjection;
        for seq in 1..=3 {
            let r = AlbumItemRecord {
                item_id: String::new(),
                album_id: "alb_01".into(),
                url: format!("https://cdn.example.com/photo_{seq}.jpg"),
                name: format!("Photo {seq}"),
                size: Some(seq * 1000),
                mime: Some("image/jpeg".into()),
                caption: None,
                sort_order: seq as i64,
                created_at_micros: seq as i64 * 1_000_000,
                is_deleted: false,
                added_by_user_id: None,
                is_spoiler: false,
            };
            proj.apply(&make_event(seq as u64, "album_item_added", &r), &state).unwrap();
        }
        let key = encode_key("alb_01", &format!("item_{:x}", 2));
        let stored = state.get("album_items", &key).unwrap();
        let mut deleted = decode_record(&stored).unwrap();
        deleted.is_deleted = true;
        proj.apply(&make_event(4, "album_item_removed", &deleted), &state).unwrap();

        assert_eq!(AlbumItemsProjection::list_items(&state, "alb_01", true).unwrap().len(), 3);
        let removed = AlbumItemsProjection::compact(&state);
        assert_eq!(removed, 1);
        assert_eq!(AlbumItemsProjection::list_items(&state, "alb_01", true).unwrap().len(), 2);
    }

    #[test]
    fn items_are_sorted_by_sort_order() {
        let state = ProjectionState::new();
        let proj = AlbumItemsProjection;
        for seq in [3u64, 1, 2] {
            let r = AlbumItemRecord {
                item_id: String::new(),
                album_id: "alb_01".into(),
                url: String::new(),
                name: format!("Item {seq}"),
                size: None,
                mime: None,
                caption: None,
                sort_order: seq as i64,
                created_at_micros: seq as i64 * 1_000_000,
                is_deleted: false,
                added_by_user_id: None,
                is_spoiler: false,
            };
            proj.apply(&make_event(seq, "album_item_added", &r), &state).unwrap();
        }
        let items = AlbumItemsProjection::list_items(&state, "alb_01", false).unwrap();
        assert_eq!(items[0].sort_order, 1);
        assert_eq!(items[1].sort_order, 2);
        assert_eq!(items[2].sort_order, 3);
    }

    #[test]
    fn bad_payload_returns_error() {
        let state = ProjectionState::new();
        let event = DurableEvent {
            commit_seq: 1,
            stream_id: "alb_01".into(),
            event_type: "album_item_added".into(),
            payload: vec![0xde, 0xad],
        };
        let result = AlbumItemsProjection.apply(&event, &state);
        assert!(result.is_err());
    }

    #[test]
    fn an_added_event_keeps_its_adder_and_an_old_one_has_none() {
        let state = ProjectionState::new();
        let old = sample_item();
        let new = AlbumItemRecord { added_by_user_id: Some(7), ..sample_item() };
        let events = [
            // What a build from before the header wrote, then version 1, then 2.
            DurableEvent {
                payload: postcard::to_allocvec(&AlbumItemRecordV1::from(&old)).unwrap(),
                ..make_event(1, "album_item_added", &old)
            },
            make_event(2, "album_item_added", &old),
            make_event(3, "album_item_added", &new),
        ];
        for event in &events {
            AlbumItemsProjection.apply(event, &state).unwrap();
        }
        let adder = |id: &str| AlbumItemsProjection::get_item(&state, "alb_01", id).unwrap().unwrap().added_by_user_id;
        assert_eq!([adder("item_1"), adder("item_2"), adder("item_3")], [None, None, Some(7)]);
    }

    /// Only a spoiler is stored in version 3, and taking the mark off again
    /// gives back the bytes from before it.
    #[test]
    fn the_spoiler_mark_comes_and_goes_without_touching_the_rest() {
        let state = ProjectionState::new();
        let row = || state.get("album_items", &encode_key("alb_01", "item_1")).unwrap();
        for (adder, version) in [(None, 1), (Some(7), 2)] {
            let plain = AlbumItemRecord { added_by_user_id: adder, ..sample_item() };
            AlbumItemsProjection.apply(&make_event(1, "album_item_added", &plain), &state).unwrap();
            let before = row();
            assert_eq!(before[versioned::HEADER_LEN - 1], version);
            let mut item = decode_record(&before).unwrap();
            assert!(!item.is_spoiler);
            item.is_spoiler = true;
            AlbumItemsProjection.apply(&make_event(2, "album_item_updated", &item), &state).unwrap();
            assert_eq!(row()[versioned::HEADER_LEN - 1], 3);
            assert_eq!(decode_record(&row()).unwrap(), item);
            item.is_spoiler = false;
            AlbumItemsProjection.apply(&make_event(3, "album_item_updated", &item), &state).unwrap();
            assert_eq!(row(), before);
        }
    }

    /// A record this build cannot read is an error, never an item with a
    /// guessed adder.
    #[test]
    fn a_damaged_or_newer_record_is_refused() {
        let v2 = encode_record(&AlbumItemRecord { added_by_user_id: Some(300), ..sample_item() });
        for cut in 0..v2.len() {
            assert!(decode_record(&v2[..cut]).is_err(), "cut at {cut}");
        }
        assert!(decode_record(&[v2.clone(), vec![0]].concat()).is_err());
        let version_at = |version: u8| {
            let mut bytes = v2.clone();
            bytes[versioned::HEADER_LEN - 1] = version;
            bytes
        };
        for version in [0, 1, 3, 4, 255] {
            assert!(decode_record(&version_at(version)).is_err(), "version {version}");
        }
        let v3 = encode_record(&AlbumItemRecord { is_spoiler: true, ..sample_item() });
        for cut in 0..v3.len() {
            assert!(decode_record(&v3[..cut]).is_err(), "spoiler cut at {cut}");
        }
    }
}
