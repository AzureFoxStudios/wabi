---
name: wabi-wabidb-replay
description: "Trace WabiDB writes and replay when a projection diverges after restart or a record format changes."
version: 1.0.0
metadata:
  hermes:
    tags: [wabi, wabidb, replay, migrations]
---

# WabiDB write and replay review

Candidate dated 2026-12-30. Proposed reviewer is the WabiDB maintainer. Record the reviewer and decision on the [skills card](https://wabi.chat/?wabiNav=channel&channelId=ch_460) task_786756f017f5478ea06391f2fdfe4b6a.

## Trace the failing command

1. Capture the command name, idempotency key presence and expected projection entry in a disposable fixture. Check whether a retry was deduplicated before it entered the sequencer.
2. Follow the command from stream records to the durable commit index and projection application. A stream tail alone cannot prove a successful commit. Partial writes can leave unindexed orphans. Preserve burned sequence numbers. A successful response requires durability and application.
3. Compare live state, a reopened snapshot plus later events, and a fresh replay of the same fixture. Respect the snapshot watermark and global commit order. Check the first divergent sequence and the read model's applied position before changing decoding or projection logic.
4. For a migration, preserve the historical fixture and add mixed old/new coverage. Regenerating old records with the current encoder discards the compatibility evidence. Never remove an operator snapshot to try this.

## Pinned source

- [run_command](https://github.com/AzureFoxStudios/wabi/blob/bb84996e0eee531e1258d41c049db38a582c4b2b/core/crates/wabidb/src/sequencer/run_command.rs#L58-L117) <!-- sha256 bb47bee68e8dacdd4c67685ffa8574ac32aa19b87f59339f5a3399aa39c45d42 -->
- [replay_projections](https://github.com/AzureFoxStudios/wabi/blob/bb84996e0eee531e1258d41c049db38a582c4b2b/core/crates/wabidb/src/engine/replay.rs#L137-L158) <!-- sha256 f8a4aed9a5f3b30c437f16f207472086549678c07d5cf32f3d582a2687c45650 -->
- [pre_versioning_log_replays_to_the_same_state](https://github.com/AzureFoxStudios/wabi/blob/bb84996e0eee531e1258d41c049db38a582c4b2b/core/crates/wabidb/src/tests/pre_versioning_fixture.rs#L471-L489) <!-- sha256 c8627b9c741442b3b131a149004eee2477478323a5f8c71ec3830687a1af3645 -->

Read Council Review 1 in docs/architecture/wabidb-council-reviews.md for durability decisions. For replication boundaries see the [clustering wiki](https://wabi.chat/?wabiNav=wiki_page&channelId=ch_460&pageId=page_4d79). Local recovery does not establish failover readiness.

## Acceptance

Run `cargo test --locked -p wabidb pre_versioning_log` and `cargo test --locked -p wabidb replay_applies` in a trusted test checkout. Check that each filter ran tests. Record the build, first divergent sequence, state comparison and passing regression. Revalidate changed or unavailable ranges before applying this guidance.
