# What the server stores, and what it can rely on

For operators who choose how long messages stay, and for whoever adds something that
has to be stored. The format is in [STORAGE_FORMAT.md](STORAGE_FORMAT.md), the backups in
[BACKUP_AND_RECOVERY.md](../deployment/BACKUP_AND_RECOVERY.md).

A statement about what the engine does ends with the test that shows it. Tests without
a path are in `core/crates/wabidb/src`.

## 1. Where things are

| Place | Who has it | What is there |
|---|---|---|
| **The database** (`wabidb/wabi.sqlite3`) | the server | Accounts, rooms, messages, forum, wiki, projects, albums, payments, sign-outs: what people share. |
| **Files beside it** | the server | Uploads, settings, keys, Lore. The list is in [INSTANCE_RECOVERY_INVENTORY.md](INSTANCE_RECOVERY_INVENTORY.md). |
| **The browser** (IndexedDB) | each person | Settings, what somebody wrote until the server has it or they take it away, the ids of messages they deleted until the server has answered, and what somebody chose to keep. It does not make the server optional. |

There is no database server to install. The engine is a part of `wabi-server`, and
SQLite is a part of the engine. The data folder must be on a disk of the same computer:
SQLite's write-ahead log does not work on a network share, and the start says so.

One process has the folder at a time (test:
`engine::process_lock_tests::process_lock_excludes_another_engine_and_releases_after_kill`).
`wabidb-cli` only reads and works beside a running server.

## 2. How long messages stay

The database knows this for each room (table `keep_times`), and the server looks at it
before it stores anything:

- **`live`**: the message goes to whoever is there, and is not written to the database
  (test:
  `core/crates/wabi-server/tests/channel_access_contract.rs::the_times_of_an_older_version_hold_from_the_first_request`).
  It is in the server's memory for a while.
- **for a time**: it is stored together with the moment at which it is over, and deleted
  then. When the room gets another time later, that moment stays (test:
  `projections::keep_times::tests::a_new_time_counts_for_the_messages_made_from_then_on`).
- **`forever`**: it is stored, and the server never deletes it by itself.

A room for which nobody chose anything keeps its messages for a day (test:
`core/crates/wabi-server/src/api/retention_policy.rs::tests::a_room_keeps_its_messages_for_the_time_somebody_chose_or_a_day`).
More: [MESSAGE_RETENTION.md](../features/MESSAGE_RETENTION.md).

"Not stored" does not mean secret: whoever runs the server can read what goes through it,
unless it is encrypted ([ENCRYPTION_STATUS.md](../ENCRYPTION_STATUS.md)).

## 3. What a change can rely on

- **An answer means it is on the disk.** When `run_command` returns `Ok`, the change
  survives a power cut, and every reader sees it (tests:
  `tests::store_flow::an_answered_change_is_there_for_everybody`,
  `tests::power_cut::what_was_confirmed_survives_a_power_cut_between_any_two_fsyncs`,
  `tests::power_cut::what_was_confirmed_survives_a_power_cut_during_any_fsync`).
- **A refusal means nothing of it is there**, and it does not disturb the changes that were
  saved with it (test: `tests::store_flow::a_failed_change_takes_nothing_with_it`).
- **All of it or nothing.** Nobody ever reads half of a change (test:
  `tests::store_flow::nobody_reads_half_of_a_change`).
- **A full disk** refuses changes and loses nothing. When there is room again, it goes on
  (test: `tests::store_flow::a_full_disk_saves_nothing_and_later_changes_work_again`).
- **A disk that fails** in the moment of saving is the one case where nobody can say what
  was saved. The answer says so, and nothing more is written until the next start (test:
  `tests::power_cut::a_disk_that_fails_stops_the_writing_and_loses_nothing_confirmed`).
- **Damage in the file** stops the writing as soon as it is found (test:
  `tests::store_flow::damage_found_while_it_runs_stops_the_writing`).

The disk of the power-cut tests keeps only what was synced. They do not cover a disk that
says it has saved something and has not. And SQLite has no checksum over its pages: when a
bad disk turns a letter of a message into another one, nobody notices, while damage in the
structure of the file is found. A file system with checksums (btrfs, ZFS) notices both.

## 4. Why it is fast

- **One thread writes.** It takes every change that waits, applies them one after the
  other, and saves them with one disk wait. A hundred people who write at once cost the
  disk as much as one.
- **A busy room shares its saves too.** Messages of one room are checked one after the
  other, but the next one does not wait for the disk: once a message has its place in the
  writer's line, the next one may take its own, and both are saved together. The room is
  still told in the order in which they were stored, each message once. Whoever needs the
  room for themselves (a ban, a join, an edit, a delete, a call) waits until every message
  that is being saved was told (`message_turn_beside_others` and `publication_gate` in
  `core/crates/wabi-server/src/channel_access.rs`; test:
  `core/crates/wabi-server/tests/message_delivery_contract.rs::a_busy_room_shows_everybody_the_stored_order`).
- **Everybody reads at the same time**, on a few connections of their own. Reading never
  waits for writing, and writing never waits for reading.
- **There is one copy**, and every message is in it once. Nothing is built up in memory at a start, so a server with a
  million messages is there as fast as an empty one, and takes no more memory for them.
  What SQLite keeps in memory is limited (4 MB for the writer, 1 MB for each reader); the
  system keeps the rest of the file as long as nobody else needs the memory.

A small thread beside the writer folds the write-ahead log into the file, so that it
stays short (test: `tests::store_flow::the_log_does_not_grow_for_ever`). It sleeps
when nobody writes.

## 5. What a delete does

A message that somebody deletes, an edit, a room that is cleared, a message whose time
is over: the text is overwritten where it is in the file, and the write-ahead log, which
still has the old page, is emptied before the delete is answered (test:
`tests::store_flow::deleted_text_is_in_no_file`). When something reads the whole database
at that moment, such as a backup, it is emptied right after that.

One thing is left then. When a page of the file is full, SQLite moves a part of its rows
to another page, and their bytes stay where they were, in a gap that nothing points to.
`secure_delete` does not reach those old copies. In a test with 20,000 messages in 50 rooms
and half of them deleted, about one text in a hundred was still in the file like that. So a
minute after a delete, and an hour after any other change, the engine looks at the pages
that were written since and fills these gaps with zeros (`store/gaps.rs`; test:
`tests::store_flow::old_copies_of_deleted_text_go_too`). After that the text is in no file
of the database. Which pages were written it reads from the write-ahead log
(`store/written.rs`), so this costs as much as there is written and not as much as there is
stored. Only a minute after a start it goes through all pages once, because the last server
may have been stopped before it got to it: that takes less than a second for 25 MB, and a
quarter of a minute for a gigabyte.

It leaves a file alone from 128 GB on, where SQLite puts pages of another kind among the
others, and one that another program has turned into a file with `auto_vacuum`. Then the old
copies stay, and the log of the server says so once. A page that does not add up is never
written to (test: `store::gaps::tests::a_file_with_pages_of_another_kind_is_left_alone`).

A room that is deleted takes everything in it along, in the same way, in steps
(`projections/deleted_rooms.rs`; [overview](overview.md#deleting-a-room)).

What a delete does not reach:

- backups and copies that were made before,
- `before-sqlite/`, until the server has run on ten different days since the move from an older version,
- what the disk itself keeps: an SSD writes to new places and clears old ones later, and
  a file system with snapshots keeps the old state,
- what other people have on their own devices.

## 6. Adding something

What is stored belongs to a projection (`core/crates/wabidb/src/projections`): it takes
events of its types and writes rows. The server sends a command with events; the writer
asks `projections::admission` whether the command is allowed, applies the events and saves
them. No event is kept: the rows are the data. So a projection has to store
everything that will be needed later.

Stored records have a version; how to change one is in
[STORAGE_FORMAT.md](STORAGE_FORMAT.md) §4.1. For projections from outside the engine there
are domain modules ([DOMAIN_MODULES.md](DOMAIN_MODULES.md)).
