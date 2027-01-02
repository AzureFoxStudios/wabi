//! Tells the realtime layer that a room's forum, wiki, gallery, cards or
//! meetings changed. Every way to write these (a person, a bot, an AI connection, a
//! Project worker) commits through this adapter, so this is the one place that
//! sees them all, and it sees only what was really saved.
use tokio::sync::mpsc;

use super::WdbAdapter;

/// Which page of a room changed. Nothing about what was written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomChangeKind {
    Forum,
    Wiki,
    Gallery,
    Tasks,
    Meetings,
}

impl RoomChangeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Forum => "forum",
            Self::Wiki => "wiki",
            Self::Gallery => "gallery",
            Self::Tasks => "tasks",
            Self::Meetings => "meetings",
        }
    }

    /// The page a stored event belongs to. `wiki_revision_created` is left out:
    /// it is the first half of an edit and `wiki_page_edited` follows it.
    fn of_event(event_type: &str) -> Option<Self> {
        Some(match event_type {
            "forum_thread_created"
            | "forum_post_created"
            | "forum_post_edited"
            | "forum_post_deleted"
            | "forum_post_voted"
            | "forum_post_solution_set"
            | "forum_thread_meta_updated" => Self::Forum,
            "wiki_page_created" | "wiki_page_edited" | "wiki_page_deleted" => Self::Wiki,
            // The Gallery page shows the room's albums; works and feedback are
            // the older records of the same page.
            "album_created"
            | "album_deleted"
            | "album_item_added"
            | "album_item_removed"
            | "album_item_updated"
            | "gallery_work_uploaded"
            | "gallery_work_edited"
            | "gallery_work_deleted"
            | "gallery_feedback_added"
            | "gallery_feedback_deleted" => Self::Gallery,
            // Agreeing on something can also settle the question on a card.
            "project_task_created" | "project_task_updated" | "project_decision_saved" | "project_review_saved" | "project_handover_saved" | "project_rule_saved" => Self::Tasks,
            "meeting_saved" | "meeting_answered" | "hours_asked" | "hours_given" | "hours_erased" => Self::Meetings,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomChange {
    pub channel_id: String,
    pub kind: RoomChangeKind,
}

impl WdbAdapter {
    /// Hands out the stream of saved changes; a later call takes it over. Until
    /// the first call (command line tools) changes are not collected at all.
    pub fn take_room_changes(&self) -> mpsc::UnboundedReceiver<RoomChange> {
        let (sender, receiver) = mpsc::unbounded_channel();
        *self.room_changes.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(sender);
        receiver
    }

    /// For what a forum keeps outside the database: its labels and awards.
    pub fn note_forum_change(&self, room_id: &str) {
        self.note_room_change("forum_thread_meta_updated", Some(room_id));
    }

    /// Called after the commit. It cannot wait and cannot fail the write.
    pub(super) fn note_room_change(&self, event_type: &str, room_id: Option<&str>) {
        let (Some(kind), Some(room_id)) = (RoomChangeKind::of_event(event_type), room_id) else { return };
        let listener = self.room_changes.read().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(listener) = listener.as_ref() {
            let _ = listener.send(RoomChange { channel_id: room_id.to_owned(), kind });
        }
    }
}
