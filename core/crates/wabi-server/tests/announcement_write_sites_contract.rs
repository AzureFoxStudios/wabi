//! Every call of the two write checks in `src/`, with the reason it uses that
//! one. In an Announcement channel only staff add or change content (owner's
//! answer 14): a handler that does so calls `require_contribution` (or a
//! helper built on it). `require_participation` alone is right only for the
//! classes below. A call that is not listed, or that changed class, fails.
//!
//! Not covered: a writer checked only through `require_access`, as the message
//! routes are (they call `require_announcement_poster` themselves; see
//! `announcement_posting_contract.rs`), and a call hidden in a macro.
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Class {
    /// Adds or changes content: `require_contribution` or a helper on it.
    Contribution,
    /// A helper built on `require_contribution`.
    ContributionHelper,
    /// Takes something away and adds nothing.
    Removal,
    /// Reached only for a DM or group.
    PrivateChatOnly,
    /// The Announcement step follows later in the same request.
    CheckedAfter,
    /// The room is always a Project (Planning or Lore kind).
    KindNeverAnnouncement,
    /// Says yes, maybe or no, like a reaction: no words of one's own.
    Answer,
    /// A helper built on `require_participation`.
    Helper,
}
use Class::*;

/// Calls that include the Announcement step.
const STAFF_CHECKED: &[&str] = &[
    "require_contribution(",
    "require_contribution_write(",
    "ensure_channel_contributor(",
    "ensure_channel_addition(",
    "require_edit_participation(",
    "require_game_participation(",
];
/// Calls that do not.
const OPEN: &[&str] = &["require_participation(", "require_participation_but_rules(", "require_participation_of_other(", "conversation_bots::require_write(", "ensure_channel_participant("];

/// (file relative to src, enclosing fn, class, reason). One row per call.
const TABLE: &[(&str, &str, Class, &str)] = &[
    ("api/admin.rs", "bot_can_work_in", KindNeverAnnouncement, "a Project request; it only counts what waits"),
    ("api/admin.rs", "request_can_be_claimed", KindNeverAnnouncement, "a Project request; it only counts what waits"),
    ("api/ai_files.rs", "finish", CheckedAfter, "the member's half; the bot's own upload then meets require_contribution"),
    ("api/ai_gallery.rs", "call", CheckedAfter, "the member's half; anything but a Gallery is refused right after, and the bot's own upload meets require_contribution"),
    ("api/ai_tools.rs", "member_may_write", CheckedAfter, "the member's half; the bot's own request then meets require_contribution or a Project kind"),
    ("api/albums.rs", "add_item", Contribution, "adds or changes something others in the room see"),
    ("api/albums.rs", "create_album", Contribution, "adds or changes something others in the room see"),
    ("api/albums.rs", "delete_album", Removal, "an album's owner or higher staff deletes it"),
    ("api/albums.rs", "delete_item", Removal, "who added it, its uploader or higher staff takes an item out of an album"),
    ("api/albums.rs", "publish_gallery_file", Contribution, "adds or changes something others in the room see"),
    ("api/albums.rs", "reorder_items", Contribution, "changes the order others in the room see"),
    ("api/albums.rs", "set_item_spoiler", Contribution, "covers or uncovers a picture for everybody in the room"),
    ("api/albums.rs", "set_item_words", Contribution, "changes the name and caption others in the room see"),
    ("api/bots.rs", "authorize_bot_post", CheckedAfter, "require_bot_poster follows in the same fn"),
    ("api/bots.rs", "hold_files", CheckedAfter, "the files of a post; authorize_bot_post asks about the post itself, before this and after it"),
    ("api/bots.rs", "require_still_welcome", CheckedAfter, "the member's half; require_announcement_poster follows in the same fn"),
    ("api/bots.rs", "require_still_welcome", CheckedAfter, "require_bot_poster follows in the same fn"),
    ("api/channels.rs", "set_channel_retention", PrivateChatOnly, "called only for a DM or group; community rooms need an admin"),
    ("api/conversation_bots.rs", "change", PrivateChatOnly, "refuses anything but a DM or group right after"),
    ("api/conversation_bots.rs", "require_contribution_write", ContributionHelper, "its callers are listed here"),
    ("api/conversation_bots.rs", "require_write", Helper, "its callers are listed here"),
    ("api/conversation_notes.rs", "require_conversation_write", PrivateChatOnly, "refuses anything but a DM or group right after"),
    ("api/forum.rs", "delete_post", Removal, "the author or higher staff deletes a post"),
    ("api/forum.rs", "mark_solution", Contribution, "adds or changes something others in the room see"),
    ("api/forum.rs", "vote_post", Contribution, "adds or changes something others in the room see"),
    ("api/forum_extras.rs", "give", Contribution, "adds or changes something others in the room see"),
    ("api/gallery.rs", "add_feedback", Contribution, "adds or changes something others in the room see"),
    ("api/gallery.rs", "delete_feedback", Removal, "the author or higher staff deletes feedback"),
    ("api/gallery.rs", "delete_work", Removal, "the author or higher staff deletes a work"),
    ("api/gallery.rs", "edit_work", Contribution, "adds or changes something others in the room see"),
    ("api/gallery.rs", "upload_work", Contribution, "adds or changes something others in the room see"),
    ("api/incidents.rs", "create_incident", Contribution, "adds or changes something others in the room see"),
    ("api/incidents.rs", "resolve_incident", Contribution, "adds or changes something others in the room see"),
    ("api/incidents.rs", "update_incident", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "admit_change_set", Contribution, "adds, changes or removes files others in the room see, a review branch included"),
    ("api/lore.rs", "admit_file_upload", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "admit_recording_upload", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "approve_review_branch", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "create_branch", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "create_repo", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "delete_binding", Contribution, "the repository holds other people's work, and a delete commits a message"),
    ("api/lore.rs", "delete_file", Contribution, "the repository holds other people's work, and a delete commits a message"),
    ("api/lore.rs", "delete_repo", Contribution, "the repository holds other people's work, and a delete commits a message"),
    ("api/lore.rs", "ensure_channel_addition", ContributionHelper, "its callers are listed here"),
    ("api/lore.rs", "ensure_channel_contributor", ContributionHelper, "its callers are listed here"),
    ("api/lore.rs", "ensure_channel_participant", Helper, "its callers are listed here"),
    ("api/lore.rs", "import_repo", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "link_repo", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "lock_file", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "merge_branch", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "promote_from_message", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "refresh_mirror_cache", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "register_external_mirror", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "reject_review_branch", Contribution, "the repository holds other people's work, and a delete commits a message"),
    ("api/lore.rs", "set_binding", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "snapshot", Contribution, "adds or changes something others in the room see"),
    ("api/lore.rs", "unlock_file", Removal, "lets go of a lock; nothing in the repository changes"),
    ("api/lore.rs", "update_repo", Contribution, "adds or changes something others in the room see"),
    ("api/member_ai_rooms.rs", "room_refusal", CheckedAfter, "puts an AI in the member list and publishes nothing; what the AI writes then meets require_contribution or require_bot_poster"),
    ("api/meetings.rs", "answer_meeting", Answer, "whether one comes to a meeting that staff made here"),
    ("api/meetings.rs", "create_meeting", Contribution, "adds or changes something others in the room see"),
    ("api/meetings.rs", "to_change", ContributionHelper, "moving and cancelling, both listed through it"),
    ("api/project_runs.rs", "admission", KindNeverAnnouncement, "require_project comes first"),
    ("api/project_runs.rs", "create", KindNeverAnnouncement, "require_project comes first"),
    ("bot_inbox.rs", "room_commands", CheckedAfter, "writes nothing: it lists the commands of bots that can answer here, and rights_in has left out who was not picked for an Announcement channel"),
    ("bot_sponsor.rs", "requester_is_out", KindNeverAnnouncement, "asked for a run of a Project, whose handler has checked that it is one"),
    ("api/project_decisions.rs", "create_decision", KindNeverAnnouncement, "require_project comes first"),
    ("api/project_decisions.rs", "review_decision", KindNeverAnnouncement, "require_project comes first"),
    ("api/project_workroom.rs", "check_in", KindNeverAnnouncement, "require_project comes first"),
    ("api/project_workroom.rs", "write", KindNeverAnnouncement, "require_project comes first"),
    ("api/project_rules.rs", "write", KindNeverAnnouncement, "require_project comes first"),
    ("project_rules.rs", "may_run", KindNeverAnnouncement, "a rule belongs to a Project"),
    ("api/project_reviews.rs", "write", KindNeverAnnouncement, "require_project comes first"),
    ("api/project_runs.rs", "worker_seen_since", KindNeverAnnouncement, "a worker is registered only in a Project"),
    ("api/project_runs.rs", "workers", KindNeverAnnouncement, "require_project comes first"),
    ("api/project_tasks.rs", "claim_task", KindNeverAnnouncement, "require_project comes first"),
    ("api/project_tasks.rs", "create_task", KindNeverAnnouncement, "require_project comes first"),
    ("api/project_tasks.rs", "update_task", KindNeverAnnouncement, "require_project comes first"),
    ("api/upload.rs", "add_small_copy", Contribution, "adds or changes something others in the room see"),
    ("api/upload.rs", "admit_upload", Contribution, "adds or changes something others in the room see"),
    ("api/whiteboard.rs", "put_board_document", Contribution, "adds or changes something others in the room see"),
    ("api/whiteboard.rs", "put_board_document", Contribution, "adds or changes something others in the room see"),
    ("api/whiteboard.rs", "upload_whiteboard_font", Contribution, "adds or changes something others in the room see"),
    ("api/whiteboard.rs", "upload_whiteboard_font", Contribution, "adds or changes something others in the room see"),
    ("api/whiteboard.rs", "upload_whiteboard_font", Contribution, "adds or changes something others in the room see"),
    ("api/whiteboard.rs", "upload_whiteboard_image", Contribution, "adds or changes something others in the room see"),
    ("api/whiteboard.rs", "upload_whiteboard_image", Contribution, "adds or changes something others in the room see"),
    ("api/whiteboard.rs", "upload_whiteboard_image", Contribution, "adds or changes something others in the room see"),
    ("api/wiki.rs", "create_page", Contribution, "adds or changes something others in the room see"),
    ("api/wiki.rs", "delete_page", Removal, "the author or higher staff deletes a page"),
    ("api/wiki.rs", "update_page", Contribution, "adds or changes something others in the room see"),
    ("api/workspace.rs", "require_edit_participation", ContributionHelper, "its callers are listed here"),
    ("api/workspace.rs", "review", Contribution, "adds or changes something others in the room see; only who deletes their own comment passes without it"),
    ("api/workspace.rs", "set_access", Contribution, "adds or changes something others in the room see"),
    ("api/workspace.rs", "set_protection", Contribution, "adds or changes something others in the room see"),
    ("api/workspace.rs", "sync_artifact", Contribution, "adds or changes something others in the room see"),
    ("api/workspace_present.rs", "control", Contribution, "adds or changes something others in the room see"),
    ("api/workspace_present.rs", "control", Removal, "only for the action \"end\", which takes the presentation away"),
    ("api/workspace_present.rs", "heartbeat", Contribution, "the pointer is drawn on every viewer's screen"),
    ("api/workspace_present.rs", "may_post", ContributionHelper, "says whether somebody may write there; it writes nothing, and nobody is handed the slides without it"),
    ("api/workspace_present.rs", "question", Contribution, "adds or changes something others in the room see"),
    ("api/workspace_present.rs", "start", Contribution, "adds or changes something others in the room see"),
    ("api/workspace_present.rs", "start", Contribution, "adds or changes something others in the room see"),
    ("channel_access.rs", "require_participation", Helper, "it adds whether the rules are accepted; its callers are listed here"),
    ("channel_access.rs", "chat_participation", Helper, "adds the Announcement step itself"),
    ("channel_access.rs", "require_contribution", Helper, "adds the Announcement step itself"),
    ("channel_access.rs", "require_participation_of_other", Helper, "its callers are listed here"),
    ("socketio/dm_moderation.rs", "on_delete_dm", PrivateChatOnly, "deletes a DM"),
    ("socketio/game_ops.rs", "on_game_claim", Contribution, "adds or changes something others in the room see"),
    ("socketio/game_ops.rs", "on_game_create", Contribution, "adds or changes something others in the room see"),
    ("socketio/game_ops.rs", "on_game_move", Contribution, "adds or changes something others in the room see"),
    ("socketio/game_ops.rs", "on_game_pass", Contribution, "adds or changes something others in the room see"),
    ("socketio/game_ops.rs", "require_game_participation", ContributionHelper, "its callers are listed here"),
    ("socketio/group_members_messages.rs", "on_edit_message", CheckedAfter, "require_announcement_poster follows in the same fn"),
    ("socketio/whiteboard_ops.rs", "on_whiteboard_cursor", Contribution, "adds or changes something others in the room see"),
    ("socketio/whiteboard_ops.rs", "admit_drawing", Contribution, "adds or changes something others in the room see"),
    ("socketio/whiteboard_ops.rs", "admit_drawing", Contribution, "adds or changes something others in the room see"),
];

fn ident(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// The name in `fn <name>(` or `fn <name><` on this line.
fn fn_name(line: &str) -> Option<&str> {
    line.match_indices("fn ").find_map(|(at, _)| {
        let whole = !line[..at].ends_with(ident);
        let rest = &line[at + 3..];
        let end = rest.find(|c| !ident(c))?;
        (whole && end > 0 && matches!(rest[end..].chars().next(), Some('(' | '<'))).then(|| &rest[..end])
    })
}

/// (enclosing fn, whether the call includes the Announcement step) for every
/// call in one source text.
fn scan(source: &str) -> Vec<(String, bool)> {
    let mut found = vec![];
    let mut current = "<file>";
    for line in source.lines().filter(|line| !line.trim_start().starts_with("//")) {
        if let Some(name) = fn_name(line) {
            current = name;
        }
        for (tokens, checked) in [(STAFF_CHECKED, true), (OPEN, false)] {
            for token in tokens {
                for (at, _) in line.match_indices(token) {
                    let before = &line[..at];
                    if !before.ends_with(ident) && !before.trim_end().ends_with("fn") {
                        found.push((current.to_owned(), checked));
                    }
                }
            }
        }
    }
    found
}

fn problems(found: &[(String, String, bool)], table: &[(&str, &str, Class, &str)]) -> Vec<String> {
    let mut left: Vec<_> = table.iter().map(|(file, name, class, _)| (*file, *name, matches!(class, Contribution | ContributionHelper))).collect();
    let mut problems = vec![];
    for (file, name, checked) in found {
        match left.iter().position(|row| *row == (file.as_str(), name.as_str(), *checked)) {
            Some(at) => drop(left.remove(at)),
            None => problems.push(format!(
                "{file} {name}: this {} call is not listed. Use require_contribution, unless the write only removes something or never happens in a community channel; then list it with its reason.",
                if *checked { "require_contribution" } else { "require_participation" }
            )),
        }
    }
    problems.extend(left.iter().map(|(file, name, _)| format!("{file} {name}: listed, but there is no such call any more")));
    problems
}

#[test]
fn scanner_reports_an_unlisted_require_participation_call() {
    let source = "
/// require_participation( in a comment is not a call
pub async fn require_participation(state: &AppState) {}
async fn save_poll<T>(state: &AppState) {
    // require_participation(state)
    channel_access::require_participation(state, user, id).await?;
}
async fn close_poll(state: &AppState) {
    channel_access::require_contribution(state, user, false, id).await?; not_require_participation(state);
}
";
    let found: Vec<_> = scan(source).into_iter().map(|(name, checked)| ("poll.rs".to_owned(), name, checked)).collect();
    assert_eq!(found, [
        ("poll.rs".into(), "save_poll".into(), false),
        ("poll.rs".into(), "close_poll".into(), true),
    ]);
    let table = [("poll.rs", "close_poll", Contribution, "")];
    let told = problems(&found, &table);
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0].contains("save_poll") && told[0].contains("Use require_contribution"), "{told:?}");
    // A listed contribution that goes back to the open check is reported too.
    let back = [("poll.rs".to_owned(), "close_poll".to_owned(), false)];
    assert_eq!(problems(&back, &table).len(), 2);
}

#[test]
fn written_sites_match_the_table() {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                out.push(path);
            }
        }
    }
    let root = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src"));
    let mut files = vec![];
    walk(root, &mut files);
    files.sort();
    let mut found = vec![];
    for path in files {
        let file = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
        for (name, checked) in scan(&std::fs::read_to_string(&path).unwrap()) {
            found.push((file.clone(), name, checked));
        }
    }
    assert!(found.len() > 60, "the scan found only {} calls", found.len());
    let told = problems(&found, TABLE);
    assert!(told.is_empty(), "\n{}", told.join("\n"));
    for (file, name, _, reason) in TABLE {
        assert!(!reason.is_empty(), "{file} {name} has no reason");
    }
}

/// The list of AIs that post announcements opens their own chat post, and its files go with the post.
/// A second place that opens something is a decision for the owner. `rights_in` only shows it,
/// and `require_still_welcome` asks again about the same post, after it waited for its turn.
#[test]
fn only_a_chat_post_asks_for_picked_ais() {
    let root = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src"));
    let mut asked = vec![];
    let mut dirs = vec![root.to_owned()];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                dirs.push(path);
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            for (name, line) in text.lines().scan("", |name, line| {
                if let Some(found) = fn_name(line) { *name = found; }
                Some((*name, line))
            }) {
                if !line.trim_start().starts_with("//") && !line.contains("fn ") && (line.contains("require_bot_poster(") || line.contains("posts_announcements(")) {
                    asked.push(name.to_owned());
                }
            }
        }
    }
    asked.sort();
    assert_eq!(asked, ["authorize_bot_post", "require_bot_poster", "require_still_welcome", "rights_in"]);
}
