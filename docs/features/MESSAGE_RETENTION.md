# Message retention and deletion

## What a policy controls

The Authority applies Live, timed, or Forever policies per channel. Changing the default for new channels does not rewrite existing channels' choices.

| Policy | Current behavior |
|---|---|
| Live | New member messages use the session path rather than the durable message write path. Changing a channel to Live does not purge its previous durable history, though that history may be hidden from chat until the room leaves Live mode. The durable bot-send endpoint and Lore promotion reject Live rooms. If a room changes to Live during a Lore promotion, the promotion succeeds without its optional durable chat announcement. |
| Timed | Messages are saved, and deleted by the periodic sweep once their time is over. Each message keeps the lifetime selected when it was sent, even after later policy changes. |
| Forever | No timed expiry; members' permitted manual deletion still applies. |

The policy covers messages, not what hangs on them: the Authority writes an uploaded file and a reaction to disk in a Live room as well, and they stay when the message goes. So the app offers neither there. The server does not refuse them, so another client can still send one.

At the door of a Live room the app asks the server for nothing and shows only the promise. What was said during a visit leaves the page with the visit, and a room that stops being Live while somebody is in it ends the visit too. Only a long message that somebody has open in the Reader stays there until they close it. What a person writes there never waits in the device's queue: without a connection it stays in the message field. A Live room has two numbers of its own, how long its messages stay and how many of them (10 minutes and 1,000 unless somebody changed them). The server takes them only together with the Live policy itself, and keeps a changed one only until it restarts.

An app hears a room's policy together with the room, at sign-in and whenever a room turns up: `autoDeleteAfter` is `"live"`, a time such as `"7d"`, or `null` for Forever. An app that finds nothing there (an older server, or one whose `channel_retention.json` is missing) says no time at all. Rooms without a chat carry none, because what people put into a forum, a wiki or a gallery does not go by it.

Timed expiry is not an exact delivery-time deadline. Channels with a timer of one minute or less have a one-second sweep; every channel also receives a full sweep once per minute. A sweep deletes up to 200 messages in one save and goes on until nothing is due; between two saves everybody else can send. A room for which nobody ever chose keeps its messages for a day. The Tim release fixes the millisecond-to-microsecond conversion and selects expired records within each generation before limiting the batch, so earlier Forever history cannot hide newer eligible messages.

Policy changes append an effective-at generation to `channel_retention.json`. Sends and policy updates share an ordering lock: a message that selected the old policy completes its durable or session write before the new generation begins. Existing sidecars with only a `channels` map are accepted; their one saved label is treated as having applied since the channel began because no older changes were recorded. The authenticated timeline endpoint gives the browser each message's original deadline. Empty old generations are compacted during changes, and the number of generations per channel is bounded.

The Appearance setting controls only the small per-message badge: Static (the default) shows the original fixed lifetime, such as “30s retention”; Live shows a changing “Leaves chat in …” countdown; Off hides the badge. All three modes remove a message from active chat at its deadline, even while the server's sweep is catching up.

**Upgrade effect:** corrected short-duration policies take effect much sooner than the previous faulty conversion. Preserve a stopped backup before upgrading an instance that already uses short retention. Future-only behavior starts with the first policy change on this version; an older sidecar cannot reconstruct policy changes that it never saved. An older binary ignores policy generations and can apply the latest timer to older messages, so rolling back requires a matching stopped backup of WabiDB and the sidecar or an explicit migration.

## What a delete does

A delete takes the text out of the database (built 30 December 2026, not in `main` yet). What stays is a row that says that this message was there, who wrote it and when. The older texts of an edited message go with it, and the freed bytes in the file are filled with zeros; old copies that SQLite left somewhere else in the file follow within a few minutes. A timer that runs out, an edit and a cleared channel do the same. Before that, every version of Wabi kept the text for good, encrypted in a log.

What a delete does not reach: backups and copies made before it, the older files that a server keeps until it has run on ten different days since its move into one database (until somebody deletes them, when something may have been missing at the move), what the disk itself keeps for a while, and what is on other people's devices ([what a delete does](../architecture/PERSISTENCE_MODEL.md#5-what-a-delete-does)).

Deleting a DM is a separate choice from its timer. Since 24 December 2026 (`main`) it removes the DM for the person who deletes it; the other person keeps theirs until the messages run out or they delete it too, and then the messages are erased for good, also with Forever. Deleting one message erases it for everyone, as before.

Clearing a channel is for the server owner only. Any other account, admins included, is refused with `clear-channel-error` before anything is written (rank rule: clearing reaches every author, the owner included); DMs and groups cannot be cleared. It is one save: either every message that was there is deleted, text and all, or none is. Messages that come later stay. While it runs, nobody else can send, so a channel with a very large history can hold the server up for a moment; nobody has measured that. If the save fails, it reports `clear-channel-error` and the channel stays as it was.

Channel clear requires a live server confirmation in the client. New offline queue entries are rejected; older pending clear requests are marked as failed for review rather than replayed after reconnect. The settings screen reports a server rejection or an unconfirmed timeout and asks the owner to check history before retrying.

Attachment files, explicitly saved report evidence, client caches, exports and backups have independent lifecycles. Do not promise that deleting a message deletes every copy. An older backup can restore a message that was deleted after that backup.

## Reproduce the current boundary safely

Run only against a test binary and disposable state:

```bash
cargo test --locked -p wabidb --lib projections::messages
cargo test --locked -p wabi-server --test message_retention_contract
cargo build --locked -p wabi-server --bin wabi-server --features addons
node scripts/authority-retention-smoke.mjs --binary target/debug/wabi-server
```

The runtime script creates its own temporary data directory, account, channel and upload. It verifies that earlier Forever messages survive a switch to five seconds, a later one-hour message keeps its original lifetime, five-second messages leave active history promptly before and after restart, the uploaded file remains independent, and a durable bot send is rejected in Live mode. It also checks that canary bodies do not appear in default logs. It never opens an operator's data directory.

`message_retention_contract.rs` checks that a deleted message stays gone after a restart and has no text any more, that its file is still on the disk, and that a backup made before the delete still has the message. That the text is in no file of the database, its log included, is checked by `tests::store_flow::deleted_text_is_in_no_file` and `old_copies_of_deleted_text_go_too` in the crate `wabidb`.

These are bounded checks. They do not certify report-evidence expiry, every client cache, external backups, debug logging, malicious plugins, what a disk keeps, or every failure during a multi-store policy update. See [backup and recovery](../deployment/BACKUP_AND_RECOVERY.md) and the [privacy stance](../PRIVACY_STANCE.md).

## Damaged exact-policy file

The Authority loads `channel_retention.json` before it opens the database or serves requests. Invalid JSON, missing required fields, unsupported modes and unreadable files stop startup without replacing the file. This prevents Live storage behavior from briefly falling back to durable writes while a background task loads settings.

If the file becomes damaged while the server is running, existing in-memory policies remain in effect. Policy lookup reports an error and policy changes reject the damaged file before changing runtime policy. Preserve the bytes and restore a matching stopped-instance backup; do not delete the file to clear the error. A missing file is still accepted for a fresh installation and cannot distinguish accidental deletion from a never-configured instance. The exact file is authoritative: updates save it before changing runtime policy. Keep that file with every backup. Messages are sent side by side; a change of the rule, and each save of the sweep, waits until the sends that have begun are done, and holds up new ones for that moment. The rule and the messages are in two files, so a power cut between the two can leave the one without the other.

REST and realtime `update-channel-settings` now use the same exact-policy validation and persistence function. Realtime Live/short-duration choices no longer depend solely on memory, and an unrelated channel rename does not emit a fabricated retention reset. Optional per-channel Live TTL/cap runtime controls retain their existing separate lifecycle; this change does not certify their persistence.

First-owner setup validates defaults before creating the account and applies the configured exact policy to its starter channels. If a starter-channel policy save fails, setup logs the failure and attempts to remove that channel; owner creation is not rolled back. Operators can create channels after correcting storage access.

New REST channel creation validates the saved server default and exact-policy file before creating state. If the initial exact-policy save fails, creation returns an error and attempts to remove the new channel. Cleanup failure is logged and requires operator inspection; creation is not an atomic transaction across the database and settings file. Damaged defaults must be restored, not silently replaced with a 24-hour policy.
