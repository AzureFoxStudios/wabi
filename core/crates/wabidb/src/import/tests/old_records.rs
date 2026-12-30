//! A folder from before records had a version (summer of 2026): every record in
//! it is plain postcard. `tests/fixtures/pre_versioning_records` holds one event
//! for each type of record, the tables as that version saved them when it
//! stopped, and `expected.txt`, every row as it decoded then. There was no file
//! with the messages yet; they were in the saved tables.
//!
//! The folder cannot be made again: later versions write other records.

use super::*;
use crate::projections::codec::RecordCodec;
use crate::projections::{
    album_items, dm_identities, dm_message_recipients, dm_messages, emotes, gallery, incidents, layouts, lore,
    payments, reactions, users, webhooks, whiteboard_docs, wiki,
};
use crate::store::rows::Table;

const NAME: &str = "pre_versioning_records";

fn older() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    copy(&fixture(NAME).join("engine_dir"), dir.path());
    dir
}

/// With the root key of that time.
async fn open_older(folder: &Path) -> WabiDbEngine {
    let mut config = config(folder);
    config.root_key = [0x31; 32];
    WabiDbEngine::open(config).await.unwrap()
}

/// A row's record as it decodes, by table. Tables that are not listed hold keys,
/// ids or counters, which are compared as they are.
fn describe(table: &str, value: &[u8]) -> String {
    fn show<T: std::fmt::Debug>(decoded: crate::error::Result<T>) -> String {
        match decoded {
            Ok(value) => format!("{value:?}"),
            Err(error) => format!("DECODE ERROR: {error}"),
        }
    }
    match table {
        "users" => show(users::decode_record(value)),
        "channel_members" => show(channel_members::decode_record(value)),
        "messages" | "messages_by_channel_time" => {
            // The description is older than version 2: a message without the
            // details of version 2 must read exactly as it did then.
            show(messages::decode_record(value)).replace(&format!(", extras: {:?}", messages::MessageExtras::default()), "")
        }
        "reactions" => show(reactions::decode_reaction(value)),
        "emotes" => show(emotes::decode_record(value)),
        "webhooks" => show(webhooks::decode_record(value)),
        "user_layouts" => show(layouts::decode_record(value)),
        "whiteboard_docs" => show(whiteboard_docs::decode_record(value)),
        "albums" => show(albums::decode_record(value)),
        // The same: an item without a recorded adder or a spoiler mark reads as it did then.
        "album_items" => show(album_items::decode_record(value))
            .replace(", is_spoiler: false", "")
            .replace(", added_by_user_id: None", ""),
        "wiki_pages" => show(wiki::decode_record(value)),
        "wiki_revisions" => show(wiki::decode_revision_record(value)),
        "forum_posts" => show(forum::decode_record(value)),
        "forum_votes" => show(forum::decode_voter(value)),
        "incidents" => show(incidents::decode_record(value)),
        "gallery_works" => show(gallery::decode_record(value)),
        "gallery_feedback" => show(gallery::decode_feedback_record(value)),
        "lore_repos" => show(lore::decode_repo_record(value)),
        "lore_commits" => show(lore::decode_record(value)),
        "lore_file_changes" => show(lore::decode_change_record(value)),
        "lore_tokens" => show(lore::decode_token_record(value)),
        "lore_bindings" => show(lore::decode_binding_record(value)),
        "lore_promotes" => show(lore::decode_promote_record(value)),
        "payment_account_links" => show(payments::PaymentAccountLinkRecord::decode(value)),
        "payment_intents" => show(payments::PaymentIntentRecord::decode(value)),
        "payment_policies" => show(payments::PaymentPolicyRecord::decode(value)),
        "payment_user_blocks" => show(payments::PaymentUserBlockRecord::decode(value)),
        "dm_messages" => show(dm_messages::decode_record(value)),
        "dm_message_recipients" => show(dm_message_recipients::decode_record(value)),
        "dm_identities" => show(dm_identities::decode_record(value)),
        _ => format!("raw {}", hex::encode(value)),
    }
}

/// Every row, as in `expected.txt`: table, key, record.
fn described(state: &ProjectionState) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    let mut add = |table: &str, key: &[u8], value: &[u8]| {
        found.insert(format!("{table} {} {}", hex::encode(key), describe(table, value)));
        Ok(true)
    };
    state.for_each_index_row(&mut add).unwrap();
    for (table, name) in [
        (Table::Messages, "messages"),
        (Table::MessageVersions, "messages_by_channel_time"),
        (Table::Channels, "channels"),
        (Table::ChannelMembers, "channel_members"),
        (Table::ChannelMembershipVersions, "channel_membership_versions"),
    ] {
        state.for_each_row_of(table, |key, value| add(name, key, value)).unwrap();
    }
    found
}

/// The rows as they were then, without three tables that only served to find a
/// message. SQLite has its own indexes for that.
fn as_it_was() -> BTreeSet<String> {
    let text = std::fs::read_to_string(fixture(NAME).join("expected.txt")).unwrap();
    text.lines()
        .filter(|row| {
            !["messages_by_channel ", "messages_by_author ", "message_by_id_v1 "].iter().any(|name| row.starts_with(name))
        })
        .map(str::to_owned)
        .collect()
}

/// With the saved tables, and from the log alone.
#[tokio::test]
async fn records_without_a_version_still_read_as_they_did() {
    for saved_tables in [true, false] {
        let dir = older();
        if !saved_tables {
            std::fs::remove_dir_all(dir.path().join("projections")).unwrap();
        }
        let engine = open_older(dir.path()).await;
        assert_same(&described(engine.projection_state()), &as_it_was(), &format!("saved tables: {saved_tables}"));

        // New records beside the old ones.
        let mut member = crate::tests::golden_records::channel_member();
        let old = member.clone();
        (member.user_id, member.nick) = (4_200_000_002, None);
        let payload = channel_members::encode_record(&member);
        assert!(crate::format::versioned::is_versioned(&payload));
        let stream = format!("channel_members:{}", member.channel_id);
        engine.run_command(command(vec![event("channel_member_added", &stream, payload)])).await.unwrap();
        let state = engine.projection_state();
        let mut members = channel_members::ChannelMembersProjection::list_members(state, &member.channel_id).unwrap();
        members.sort_by_key(|member| member.user_id);
        assert_eq!(members, [old, member]);
        let mut changed: Vec<_> = as_it_was().difference(&described(state)).cloned().collect();
        changed.retain(|row| !row.starts_with("channel_membership_versions "));
        assert!(changed.is_empty(), "{changed:#?}");
    }
}

async fn run_all(engine: &WabiDbEngine, events: Vec<crate::command::EventToWrite>) {
    for event in events {
        let kind = event.event_type.clone();
        engine.run_command(command(vec![event])).await.unwrap_or_else(|error| panic!("{kind}: {error}"));
    }
}

/// Four kinds of events had no version for longer than the records. Each comes
/// once in the bytes of then, once in the ones of now.
#[tokio::test]
async fn events_without_a_version_do_the_same_as_the_ones_with() {
    use crate::domain::UserDeleted;
    use crate::tests::golden_records::{
        bytes, dm_prekey_consumed, forum_post, forum_solution, forum_vote, DM_PREKEY_CONSUMED_LEGACY,
        FORUM_SOLUTION_LEGACY, FORUM_VOTE_LEGACY, USER_DELETED_LEGACY,
    };
    let down = forum::VotePayload { direction: "down".into(), ..forum_vote() };
    let second_key = dm_identities::ConsumedPayload { prekey_public: "otk2".into(), ..dm_prekey_consumed() };
    let dir = older();
    let engine = open_older(dir.path()).await;
    run_all(
        &engine,
        vec![
            // The post that the bytes of then name.
            event("forum_post_edited", "ch_forum", forum::encode_record(&forum_post())),
            event("forum_post_voted", "ch_forum", bytes(FORUM_VOTE_LEGACY)),
            event("forum_post_voted", "ch_forum", forum::encode_vote(&down)),
            event("forum_post_solution_set", "ch_forum", bytes(FORUM_SOLUTION_LEGACY)),
            event("forum_post_solution_set", "ch_forum", forum::encode_solution(&forum_solution())),
            event("user_deleted", "users", bytes(USER_DELETED_LEGACY)),
            event("user_deleted", "users", user_deletion::encode_payload(&UserDeleted { user_id: 7 })),
            event("dm_onetime_prekey_consumed", "dm_identities:9", bytes(DM_PREKEY_CONSUMED_LEGACY)),
            event("dm_onetime_prekey_consumed", "dm_identities:9", dm_identities::encode_consumed(&second_key)),
        ],
    )
    .await;
    let state = engine.projection_state();
    let post = forum::ForumProjection::get_post(state, "ch_forum", "thr_1", "post_1").unwrap().unwrap();
    // One account voted up and then down.
    let before = forum_post();
    assert_eq!((post.votes_up, post.votes_down), (before.votes_up, before.votes_down + 1));
    assert!(post.is_solution);
    assert!(!user_deletion::user_exists(state, 7).unwrap());
    let members = channel_members::ChannelMembersProjection::list_members(state, "ch_general").unwrap();
    assert!(members.is_empty(), "{members:?}");
    let keys = dm_identities::DmIdentitiesProjection::get_identity(state, 9, "dev-phone").unwrap().unwrap();
    assert!(keys.one_time_prekeys.is_empty(), "{keys:?}");
    assert!(!described(state).iter().any(|row| row.contains("DECODE ERROR")));
}

/// Records of every version side by side: ones from then, also changed since,
/// and new ones. Each is written in the lowest version that can hold it.
#[tokio::test]
async fn old_and_new_versions_of_a_record_live_side_by_side() {
    use crate::format::versioned::HEADER_LEN;
    use crate::tests::golden_records::{album_item, album_item_spoiler, album_item_with_adder, message};
    use album_items::{AlbumItemRecord, AlbumItemsProjection};

    let dir = older();
    let engine = open_older(dir.path()).await;
    let old_message = message();
    let mut pinned = old_message.clone();
    pinned.extras.is_pinned = true;
    let reply = messages::MessageRecord {
        message_id: "reply-after-upgrade".into(),
        extras: messages::MessageExtras { reply_to: Some(old_message.message_id.clone()), ..Default::default() },
        ..old_message.clone()
    };
    run_all(
        &engine,
        vec![
            event("message_edited", "ch_general", messages::encode_record(&pinned)),
            event("message_created", "ch_general", messages::encode_record(&reply)),
        ],
    )
    .await;

    let state = engine.projection_state();
    let mut old_item = AlbumItemsProjection::list_items(state, "alb_1", true).unwrap().remove(0);
    old_item.caption = Some("changed after the upgrade".into());
    let item = |kind: &str, record: &AlbumItemRecord| event(kind, "album_items:alb_1", album_items::encode_record(record));
    run_all(&engine, vec![item("album_item_updated", &old_item)]).await;
    let mut items = vec![old_item];
    for new in [album_item_with_adder(), album_item_spoiler()] {
        let new = AlbumItemRecord { is_deleted: false, ..new };
        run_all(&engine, vec![item("album_item_added", &new)]).await;
        items.push(AlbumItemRecord { item_id: format!("item_{:x}", engine.applied_commit_seq()), ..new });
    }
    let plain = AlbumItemRecord { is_deleted: false, ..album_item() };
    run_all(&engine, vec![item("album_item_added", &plain)]).await;
    let marked = AlbumItemRecord {
        item_id: format!("item_{:x}", engine.applied_commit_seq()),
        is_spoiler: true,
        ..plain
    };
    run_all(&engine, vec![item("album_item_updated", &marked)]).await;
    items.push(marked);
    drop(engine);

    let engine = open_older(dir.path()).await;
    let state = engine.projection_state();
    for record in [&pinned, &reply] {
        assert_eq!(MessagesProjection::get_message(state, "ch_general", &record.message_id).unwrap().as_ref(), Some(record));
    }
    let versions = items.iter().map(|item| {
        assert_eq!(AlbumItemsProjection::get_item(state, "alb_1", &item.item_id).unwrap().as_ref(), Some(item));
        state.get("album_items", &album_items::encode_key("alb_1", &item.item_id)).unwrap().unwrap()[HEADER_LEN - 1]
    });
    assert_eq!(versions.collect::<Vec<_>>(), [1, 2, 3, 3]);
}
