//! Per-channel moderation must be enforced by real durable commands, also after
//! a restart.
#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

use wabi_server::adapter::WdbAdapter;
use wabidb::{
    engine::wabi_store::WabiStore,
    error::WabiError,
    projections::voice_restrictions::{encode_key, DEAFENS, MUTES},
};

#[tokio::test]
async fn actual_moderation_commands_survive_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let store = WdbAdapter::open(dir.path()).await.unwrap();
    let actor = store
        .create_user("moderator", None, "fixture-hash")
        .await
        .unwrap();
    let target = store
        .create_user("target", None, "fixture-hash")
        .await
        .unwrap();
    let other = store
        .create_user("other", None, "fixture-hash")
        .await
        .unwrap();
    let channel = store
        .create_channel("voice", wabidb::domain::ChannelKind::Voice, actor, false)
        .await
        .unwrap();
    assert!(!store.is_user_muted(&channel, target).await.unwrap());
    assert!(!store.is_user_deafened(&channel, target).await.unwrap());

    store
        .mute_user(&channel, actor, target, i64::MAX)
        .await
        .unwrap();
    store.deafen_user(&channel, actor, target).await.unwrap();
    assert!(store.is_user_muted(&channel, target).await.unwrap());
    assert!(store.is_user_deafened(&channel, target).await.unwrap());
    assert!(!store.is_user_muted("unrelated", target).await.unwrap());
    assert!(!store.is_user_muted(&channel, other).await.unwrap());
    assert!(!store.is_user_deafened("unrelated", target).await.unwrap());
    assert!(!store.is_user_deafened(&channel, other).await.unwrap());
    let projected = store
        .engine()
        .projection_state()
        .get(MUTES, &encode_key(&channel, target)).unwrap()
        .unwrap();
    let projected = wabidb::projections::voice_restrictions::decode_mute(&projected).unwrap();
    assert_eq!(projected.muted_by_user_id, actor);
    assert!(projected.set_at_micros > 0);
    // A past timestamp is an expired mute, not an indefinite restriction.
    store.mute_user(&channel, actor, other, 1).await.unwrap();
    assert!(!store.is_user_muted(&channel, other).await.unwrap());
    store.unmute_user(&channel, actor, target).await.unwrap();
    store.undeafen_user(&channel, actor, target).await.unwrap();
    assert!(!store.is_user_muted(&channel, target).await.unwrap());
    assert!(!store.is_user_deafened(&channel, target).await.unwrap());
    store
        .mute_user(&channel, actor, target, i64::MAX)
        .await
        .unwrap();
    store.deafen_user(&channel, actor, target).await.unwrap();
    let watermark = store.engine().projection_state().applied_commit_seq();
    drop(store);
    let store = writer_drain::retry(
        || WdbAdapter::open(dir.path()),
        |error| matches!(error, wabidb::error::WabiError::AlreadyRunning),
    )
    .await
    .unwrap();
    assert_eq!(
        store.engine().projection_state().applied_commit_seq(),
        watermark
    );
    assert!(store.is_user_muted(&channel, target).await.unwrap());
    assert!(store.is_user_deafened(&channel, target).await.unwrap());
    assert!(!store.is_user_muted(&channel, other).await.unwrap());
    store.unmute_user(&channel, actor, target).await.unwrap();
    store.undeafen_user(&channel, actor, target).await.unwrap();
    drop(store);
    let store = writer_drain::retry(
        || WdbAdapter::open(dir.path()),
        |error| matches!(error, wabidb::error::WabiError::AlreadyRunning),
    )
    .await
    .unwrap();
    assert!(!store.is_user_muted(&channel, target).await.unwrap());
    assert!(!store.is_user_deafened(&channel, target).await.unwrap());
    assert!(store
        .engine()
        .projection_state()
        .get(MUTES, &encode_key(&channel, target)).unwrap()
        .is_none());
    assert!(store
        .engine()
        .projection_state()
        .get(DEAFENS, &encode_key(&channel, target)).unwrap()
        .is_none());
}

#[tokio::test]
async fn corrupt_or_mismatched_restriction_records_are_errors() {
    let dir = tempfile::tempdir().unwrap();
    let store = WdbAdapter::open(dir.path()).await.unwrap();
    // Deliberate corruption of a disposable database, not an implementation
    // substitute for the command tests above.
    store
        .engine()
        .change_tables(|state| {
            [MUTES, DEAFENS]
                .into_iter()
                .try_for_each(|index| state.insert(index, encode_key("voice", 9), b"CORRUPT-RESTRICTION-FIXTURE"))
        })
        .await
        .unwrap();
    assert!(matches!(
        store.is_user_muted("voice", 9).await,
        Err(WabiError::Corrupt { .. })
    ));
    assert!(matches!(
        store.is_user_deafened("voice", 9).await,
        Err(WabiError::Corrupt { .. })
    ));
    let muted = serde_json::to_vec(&wabidb::domain::MuteRecord {
        channel_id: "different-channel".into(),
        user_id: 9,
        muted_by_user_id: 1,
        until_micros: i64::MAX,
        set_at_micros: 1,
    })
    .unwrap();
    let deafened = serde_json::to_vec(&wabidb::domain::DeafenRecord {
        channel_id: "voice".into(),
        user_id: 8,
        deafened_by_user_id: 1,
        set_at_micros: 1,
    })
    .unwrap();
    store
        .engine()
        .change_tables(move |state| {
            state.insert(MUTES, encode_key("voice", 9), muted)?;
            state.insert(DEAFENS, encode_key("voice", 9), deafened)
        })
        .await
        .unwrap();
    assert!(matches!(
        store.is_user_muted("voice", 9).await,
        Err(WabiError::Corrupt { .. })
    ));
    assert!(matches!(
        store.is_user_deafened("voice", 9).await,
        Err(WabiError::Corrupt { .. })
    ));
}
