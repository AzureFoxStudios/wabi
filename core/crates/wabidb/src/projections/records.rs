//! Which record the rows of each table hold: for whoever goes through all of them.

use super::codec::RecordCodec;
use super::*;
use crate::error::{Result, WabiError};
use std::fmt::Debug;

/// The record of a row. `None`: the table has none, such as one that only holds
/// the keys of another, or it belongs to a domain module.
pub(crate) fn record_of(table: &str, key: &[u8], value: &[u8]) -> Option<Result<Box<dyn Debug>>> {
    fn record<T: Debug + 'static>(decoded: Result<T>) -> Option<Result<Box<dyn Debug>>> {
        Some(decoded.map(|record| Box::new(record) as Box<dyn Debug>))
    }
    fn json<T: serde::de::DeserializeOwned>(table: &str, value: &[u8]) -> Result<T> {
        serde_json::from_slice(value)
            .map_err(|error| WabiError::Corrupt { location: table.into(), detail: error.to_string() })
    }
    match table {
        "album_items" => record(album_items::decode_record(value)),
        "albums" => record(albums::decode_record(value)),
        "audit_log" => record(json::<audit::AuditEntry>(table, value)),
        auth_revocations::INDEX => record(auth_revocations::decode_value(key, value)),
        call_participants::INDEX_NAME if key.starts_with(call_participants::SECONDARY_INDEX_PREFIX.as_bytes()) => {
            record(call_participants::decode_keys(value))
        }
        call_participants::INDEX_NAME => record(call_participants::decode_value(value)),
        call_sessions::INDEX_NAME => record(call_sessions::decode_value(value)),
        call_signals::INDEX_NAME => record(call_signals::decode_value(value)),
        "channel_members" => record(channel_members::decode_record(value)),
        "channels" => record(channels::decode_stored(value)),
        deleted_rooms::TABLE => record(json::<deleted_rooms::DeletedRoom>(table, value)),
        community_roster::INDEX => record(community_roster::decode(value)),
        voice_restrictions::DEAFENS => record(voice_restrictions::decode_deafen(value)),
        voice_restrictions::MUTES => record(voice_restrictions::decode_mute(value)),
        "dm_identities" => record(dm_identities::decode_record(value)),
        "dm_message_recipients" => record(dm_message_recipients::decode_record(value)),
        "dm_messages" => record(dm_messages::decode_record(value)),
        "emotes" => record(emotes::decode_record(value)),
        "forum_posts" => record(forum::decode_record(value)),
        "forum_votes" => record(forum::decode_voter(value)),
        friends::INDEX => record(friends::decode(value)),
        "gallery_feedback" => record(gallery::decode_feedback_record(value)),
        "gallery_works" => record(gallery::decode_record(value)),
        game_profiles::INDEX => record(game_profiles::decode(value)),
        "incidents" => record(incidents::decode_record(value)),
        keep_times::TABLE => record(keep_times::decode(key, value)),
        "lore_bindings" => record(lore::decode_binding_record(value)),
        "lore_commits" => record(lore::decode_record(value)),
        "lore_file_changes" => record(lore::decode_change_record(value)),
        "lore_promotes" => record(lore::decode_promote_record(value)),
        "lore_repos" => record(lore::decode_repo_record(value)),
        "lore_tokens" => record(lore::decode_token_record(value)),
        meeting_hours::HOURS_INDEX => record(meeting_hours::decode_given(value)),
        meeting_hours::INDEX_NAME => record(meeting_hours::decode_question(value)),
        meetings::ANSWER_INDEX => record(meetings::decode_answer(value)),
        meetings::INDEX_NAME => record(meetings::decode_record(value)),
        "payment_account_links" => record(payments::PaymentAccountLinkRecord::decode(value)),
        "payment_intents" => record(payments::PaymentIntentRecord::decode(value)),
        "payment_policies" => record(payments::PaymentPolicyRecord::decode(value)),
        "payment_user_blocks" => record(payments::PaymentUserBlockRecord::decode(value)),
        server_notes::TABLE => record(server_notes::is_readable(key, value)),
        project_decisions::INDEX_NAME => record(project_decisions::decode_record(value)),
        project_handovers::INDEX_NAME => record(project_handovers::decode_record(value)),
        project_reviews::INDEX_NAME => record(project_reviews::decode_record(value)),
        project_rules::INDEX_NAME => record(project_rules::decode_record(value)),
        project_runs::INDEX => record(project_runs::decode(value)),
        project_runs::WORKER_INDEX => record(project_runs::decode_worker(value)),
        "project_task_history" | project_tasks::INDEX_NAME => record(project_tasks::decode_record(value)),
        "rbac_roles" => record(json::<audit::CurrentRole>(table, value)),
        "reactions" => record(reactions::decode_reaction(value)),
        recovery_codes::INDEX => record(recovery_codes::decode_value(key, value)),
        room_placement::INDEX => record(room_placement::decode(value)),
        "server_meta" => record(json::<owner::OwnerRecord>(table, value)),
        service_access::INDEX => record(service_access::decode(value)),
        upload_assets::INDEX => record(upload_assets::decode(value)),
        upload_revocations::INDEX => record(upload_revocations::decode(value)),
        "user_badges" => record(badges::decode_record(value)),
        "user_layouts" => record(layouts::decode_record(value)),
        "users" => record(users::decode_record(value)),
        "webhooks" => record(webhooks::decode_record(value)),
        "whiteboard_docs" => record(whiteboard_docs::decode_record(value)),
        "wiki_pages" => record(wiki::decode_record(value)),
        "wiki_revisions" => record(wiki::decode_revision_record(value)),
        workspace::INDEX => record(workspace::decode(value)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inspect::unreadable;
    use crate::tests::{command, event, golden_records, open};

    /// What is in the way of a list is left out of it. What decides something is an
    /// error, and no change writes over it.
    #[tokio::test]
    async fn a_row_that_cannot_be_read_is_not_a_row_that_is_not_there() {
        const DAMAGED: &[u8] = b"\xff damaged";
        let dir = tempfile::tempdir().unwrap();
        let engine = open(dir.path()).await;
        let (album, user) = (golden_records::album(), golden_records::user());
        engine
            .change_tables(move |state| {
                let good = albums::encode_key(&album.scope_type, &album.scope_id, &album.album_id);
                let bad = albums::encode_key(&album.scope_type, &album.scope_id, "alb_damaged");
                state.insert("albums", good, albums::encode_record(&album))?;
                state.insert("albums", bad, DAMAGED)?;
                state.insert("server_meta", owner::OWNER_KEY, DAMAGED)?;
                state.insert("lore_repos", lore::encode_repo_key(5), DAMAGED)?;
                state.insert("payment_user_blocks", payments::encode_user_block_key("w", 7), DAMAGED)?;
                state.insert("users", users::encode_key(user.user_id), DAMAGED)?;
                channels::insert_raw_for_tests(state, "ch_a", DAMAGED)
            })
            .await
            .unwrap();
        let state = engine.projection_state();

        let album = golden_records::album();
        let listed = albums::AlbumProjection::list_albums(state, &album.scope_type, &album.scope_id, true).unwrap();
        assert_eq!(listed, [album]);
        owner::OwnerProjection::get_owner(state).expect_err("nobody owns the server");
        lore::LoreRepoProjection::list_repos(state).expect_err("the project is free");
        payments::PaymentsProjection::list_user_blocks(state, "w").expect_err("nobody is blocked");

        for change in [
            event("user_updated", "users", users::encode_record(&golden_records::user())),
            event("channel_updated", "ch_a", br#"{"channel_id":"ch_a","name":"open"}"#.to_vec()),
        ] {
            let kind = change.event_type.clone();
            engine.run_command(command(vec![change])).await.expect_err(&kind);
        }
        assert_eq!(state.get("users", &users::encode_key(golden_records::user().user_id)).unwrap().unwrap(), DAMAGED);
        assert_eq!(channels::ChannelProjection::stored_record(state, "ch_a").unwrap().unwrap(), DAMAGED);

        let found = unreadable(dir.path()).unwrap();
        let tables: Vec<&str> = found.iter().map(|line| line.split(": 1 row(s) cannot be read").next().unwrap()).collect();
        assert_eq!(tables, ["albums", "channels", "lore_repos", "payment_user_blocks", "server_meta", "users"], "{found:#?}");
    }

    #[test]
    fn the_log_names_a_row_once() {
        assert!(codec::readable("a table of this test", b"one", emotes::decode_record(b"\xff")).is_none());
        assert!(!codec::is_news("a table of this test", b"one"));
        assert!(codec::is_news("a table of this test", b"two"));
    }
}
