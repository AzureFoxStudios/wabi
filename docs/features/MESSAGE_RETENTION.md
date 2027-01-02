# Message retention and deletion

## What a policy controls

The Authority applies Live, timed, or Forever policies per channel. Changing the default for new channels does not rewrite existing channels' choices.

| Policy | Current behavior |
|---|---|
| Live | New member messages use the session path rather than the durable message write path. Changing a channel to Live does not purge its previous durable history, though that history may be hidden from chat until the room leaves Live mode. The durable bot-send endpoint and Lore promotion reject Live rooms. If a room changes to Live during a Lore promotion, the promotion succeeds without its optional durable chat announcement. |
| Timed | Messages are saved together with the moment at which they are over, and deleted then. Each message keeps the time that held when it was sent, even after later changes. |
| Forever | No timed expiry; members' permitted manual deletion still applies. |

The policy covers messages, not what hangs on them: the Authority writes an uploaded file and a reaction to disk in a Live room as well, and they stay when the message goes. So the app offers neither there. The server does not refuse them, so another client can still send one.

At the door of a Live room the app asks the server for nothing and shows only the promise. What was said during a visit leaves the page with the visit, and a room that stops being Live while somebody is in it ends the visit too. Only a long message that somebody has open in the Reader stays there until they close it. What a person writes there never waits in the device's queue: without a connection it stays in the message field. A Live room has two numbers of its own, how long its messages stay and how many of them (10 minutes and 1,000 unless somebody changed them). The server takes them only together with the Live policy itself, and keeps a changed one only until it restarts.

An app hears a room's policy together with the room, at sign-in and whenever a room turns up: `autoDeleteAfter` is `"live"`, a time such as `"7d"`, or `null` for Forever. An app that finds nothing there (an older server, or one that waits for a `channel_retention.json` that is gone) says no time at all. Rooms without a chat carry none, because what people put into a forum, a wiki or a gallery does not go by it.

Timed expiry is not an exact delivery-time deadline. Once a second the server asks the database which messages are over, in all rooms at once, and deletes them, up to 200 in one turn, until none is left. Nobody who writes waits for that. A message that cannot be deleted is passed over, so that it does not keep the others, and tried again a minute later. A room for which nobody ever chose keeps its messages for a day.

How long a room keeps its messages is in the database (since January 2027), in the same save as everything else: a row for each room that somebody gave a time, with every time it had before, as long as a message from then may be there. A new time counts from the moment in which it is saved. Whoever sends at that moment is finished first, with the old one. A breakout room takes on the time of its voice room until somebody gives it one of its own. The app asks for the times of a room and shows each message's own end. A room can have 2,048 times at most; ones that no message needs any more are left out at the next change.

The Appearance setting controls only the small per-message badge: Static (the default) shows the original fixed lifetime, such as “30s retention”; Live shows a changing “Leaves chat in …” countdown; Off hides the badge. All three modes remove a message from active chat at its deadline, even while the server's sweep is catching up.

**A room that was deleted:** its messages with a time still go when it is over. In a room that was deleted before this version they stay in the database, because nothing says any more how long they were meant to be kept.

## What a delete does

A delete takes the text out of the database (live since 2 January 2027). What stays is a row that says that this message was there, who wrote it and when. The older texts of an edited message go with it, and the freed bytes in the file are filled with zeros; old copies that SQLite left somewhere else in the file follow within a few minutes. A timer that runs out, an edit and a cleared channel do the same. Before that, every version of Wabi kept the text for good, encrypted in a log.

What a delete does not reach: backups and copies made before it, the older files that a server keeps until it has run on ten different days since its move into one database (until somebody deletes them, when something may have been missing at the move), what the disk itself keeps for a while, and what is on other people's devices ([what a delete does](../architecture/PERSISTENCE_MODEL.md#5-what-a-delete-does)).

Deleting a DM is a separate choice from its timer. Since 24 December 2026 (`main`) it removes the DM for the person who deletes it; the other person keeps theirs until the messages run out or they delete it too, and then the messages are erased for good, also with Forever. Deleting one message erases it for everyone, as before.

Clearing a channel is for the server owner only. Any other account, admins included, is refused with `clear-channel-error` before anything is written (rank rule: clearing reaches every author, the owner included); DMs and groups cannot be cleared. It deletes 2,000 messages in each save, the oldest first, text and all. Between two saves everybody else can send; what somebody sends in that channel before the end goes too. If a save fails halfway, it reports `clear-channel-error`: the oldest messages are gone and the others are there. An open app shows all of them until it loads the channel again; clear it once more.

Channel clear requires a live server confirmation in the client. New offline queue entries are rejected; older pending clear requests are marked as failed for review rather than replayed after reconnect. The settings screen reports a server rejection or an unconfirmed timeout and asks the owner to check history before retrying.

Attachment files, explicitly saved report evidence, client caches, exports and backups have independent lifecycles. Do not promise that deleting a message deletes every copy. An older backup can restore a message that was deleted after that backup.

## Reproduce the current boundary safely

Run only against a test binary and disposable state:

```bash
cargo test --locked -p wabidb --lib projections::messages
cargo test --locked -p wabidb --lib projections::keep_times
cargo test --locked -p wabi-server --test message_retention_contract
cargo build --locked -p wabi-server --bin wabi-server --features addons
node scripts/authority-retention-smoke.mjs --binary target/debug/wabi-server
```

The runtime script creates its own temporary data directory, account, channel and upload. It verifies that earlier Forever messages survive a switch to five seconds, a later one-hour message keeps its original lifetime, five-second messages leave active history promptly before and after restart, the uploaded file remains independent, and a durable bot send is rejected in Live mode. It also checks that canary bodies do not appear in default logs. It never opens an operator's data directory.

`message_retention_contract.rs` checks that a deleted message stays gone after a restart and has no text any more, that its file is still on the disk, and that a backup made before the delete still has the message. That the text is in no file of the database, its log included, is checked by `tests::store_flow::deleted_text_is_in_no_file` and `old_copies_of_deleted_text_go_too` in the crate `wabidb`.

These are bounded checks. They do not certify report-evidence expiry, every client cache, external backups, debug logging, malicious plugins, what a disk keeps, or every failure during a multi-store policy update. See [backup and recovery](../deployment/BACKUP_AND_RECOVERY.md) and the [privacy stance](../PRIVACY_STANCE.md).

## The file of older versions

Until then the times were in `channel_retention.json`, beside the database. The first start of this version brings them into the database, once, and gives every message that is there its end. The file is not read again. An older version still needs it, so it stays until the server has run on ten different days since and the folder `wabidb/before-sqlite` is gone; then the server deletes it.

- A file that is damaged or cannot be read stops that first start and is not touched. Put it back from a backup of the same day; do not delete it to get the server going, because every room would then keep a day.
- A file that was there before and is gone: only the owner is let in and no message is deleted for its age, until the file is back or the owner goes on without it ([backup and recovery](../deployment/BACKUP_AND_RECOVERY.md#a-damaged-small-file)). A time that a room gets meanwhile counts for all messages in it, also the old ones; a room that gets none keeps a day. A server that waited already when it was updated goes on waiting, and shows a day for every room. When the owner goes on without the file, the times they gave in the older version while it waited hold again; one that is longer than a day counts for the old messages too. If the file comes back after all, its times count again for the messages from before that choice, and the choice for those after it (test: `projections::keep_times::tests`).
- An older file that has only one time for each room is taken as if that time had held since the room was made.
- Whoever goes back to an older version gets the file back too (`--write-older-files`, [the way back](../deployment/BACKUP_AND_RECOVERY.md#the-move-into-one-database)).

In the database there is no such case: when a room's times cannot be read, everything that asks for them says so, and nobody takes it for a day.

## Where a time comes from

REST and realtime `update-channel-settings` use the same check and the same function (`api::channels::apply_channel_retention`). A change that has nothing to do with the time, such as a new name, does not touch it. The settings of Live rooms in the server's memory (how long, how many) are something else and are not saved with it.

First-owner setup validates defaults before creating the account and gives the starter channels the configured time. If that cannot be saved for a channel, setup logs it and attempts to remove that channel; owner creation is not rolled back. Operators can create channels afterwards.

New REST channel creation validates the saved server default before it creates anything. The room and its time are two saves: if the second fails, creation returns an error and attempts to remove the new channel, and a failure of that is logged. Damaged defaults must be restored, not silently replaced with a day.
