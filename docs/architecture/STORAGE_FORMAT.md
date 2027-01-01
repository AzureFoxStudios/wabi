# What a Wabi server has on the disk

The byte-level reference for the data folder of the engine (`wabidb`). What the
server can rely on, and what a delete does, is in
[PERSISTENCE_MODEL.md](PERSISTENCE_MODEL.md). Everything beside this folder (uploads,
settings, keys) is in
[INSTANCE_RECOVERY_INVENTORY.md](INSTANCE_RECOVERY_INVENTORY.md).

A statement about what the engine does ends with the test that shows it. The tests
are in `core/crates/wabidb/src`.

Until the end of 2026 the engine kept an encrypted log of events with files beside
it. That format is described in this file at the Git tag `before-sqlite`. §5 says
what happens to such a folder, and [ADR-0004](ADR-0004-one-sqlite-database.md) why
it was given up.

## 1. The folder

`<data dir>/wabidb/`:

| Name | What it is |
|---|---|
| `wabi.sqlite3` | The database: one SQLite file with everything. |
| `wabi.sqlite3-wal` | SQLite's write-ahead log: the latest changes, until they are folded into the file. While a server runs, or after it was stopped by force, it belongs to the database; a copy without it lacks those changes. After an ordinary end it is not there (test: `tests::store_flow::closing_saves_what_waits_and_leaves_one_file`). |
| `wabi.sqlite3-shm` | An index of the write-ahead log. Made again at every start; never copy it. |
| `.lock` | The lock on the folder. The system holds it, not the file's existence. Never delete it. |
| `projections` | A small text file that says there is a database. An older version looks for a folder with this name and does not start (it would begin an empty server). When the database file is missing one day, the start is refused because of it (test: `tests::store_flow::a_folder_that_lost_its_database_does_not_become_a_new_server`). |
| `root_key` | The server's root key, unless `WABIDB_ROOT_KEY` is set. Written by the server, not by the engine. |
| `copies/` | A copy of the database while a backup is being made. What a crash leaves in it is deleted at the next start. |
| `before-sqlite/` | The files of the version before, until the server has run on ten different days since the move (§5). |
| `writer-fenced-v1`, `activation-pending-v1`, `live-checkpoint-v1` | Any of these stops all writing: this copy must not live a life of its own (test: `tests::store_flow::a_folder_that_says_it_is_a_copy_is_not_written`). |

The files are readable and writable by their owner only (test:
`tests::store_flow::only_its_owner_can_read_the_files`). **The database is not
encrypted.** The log of the versions before was, but the tables beside it were not, so
whoever could read the folder could read the messages then too.

Use SQLite's own tools on the file only while no server runs, or `wabidb-cli`
(`check`, `status`, `copy`), which works at any time.

## 2. The database file

- `application_id` is `0x57414249` ("WABI"), `user_version` is the layout, now **3**.
  A file of another program or of a newer layout is refused, and not one byte of it
  changed (test: `tests::store_flow::a_file_this_build_cannot_use_is_refused_and_not_touched`).
- Write-ahead log, `synchronous = FULL`: an answered change is on the disk.
- `secure_delete = ON`: freed space is overwritten with zeros. What SQLite leaves behind
  when it moves rows to another page is overwritten a little later
  ([what a delete does](PERSISTENCE_MODEL.md#5-what-a-delete-does)). That needs the table
  of pages, which SQLite only has when it is built with `SQLITE_ENABLE_DBPAGE_VTAB`
  (`.cargo/config.toml`; a build without it stops with a message).

`store/schema.rs` has the statements and says what each column holds. In short:

| Table | Key | What it holds |
|---|---|---|
| `about` | name | One row for each fact about the file: `seq` (the number of the last change), `mark` (16 random bytes, new with every new file), `root_key` (a name for the root key it belongs to, not the key), `latest_time`, after a move `imported_at`, `imported_log`, `imported_with_doubt` (what may have been missing then), `older_files_put_away`, `older_files_days` (the days on which the server ran since), and after a full disk `tried`. |
| `messages` | row number | Every message, once: its id, who wrote it, when, the text, when it is over (`expires`; empty for one that stays), and in `rest`, as JSON, what only some messages have (files, what it answers, a GIF). An edit replaces the text. |
| `message_rooms` | number | The rooms that ever had a message, each with its number. |
| `deleted_messages` | message id | A line for each message that is gone: which, whose, when it was written, when it went and why. Nothing that anybody wrote. Lines of messages whose time was over go after 30 days. |
| `channels` | room id | The room, as JSON. |
| `channel_members` | room id and account | Who is in a room. |
| `channel_membership_versions` | room id | The number of the last change of its members. |
| `module_events` | – | Events of domain modules ([DOMAIN_MODULES.md](DOMAIN_MODULES.md)). Only when a server has some. |
| `server_notes` | list and name | Small documents that only the server understands, as JSON: the devices, keys and rooms of the experimental encryption, and who deleted which direct chat (`projections/server_notes.rs` names the lists). |
| `deleted_rooms` | room id | A line for each room that somebody deleted: when, by whom, in which change, and how many messages it held. No name and no text. It stays, so that nothing is written into such a room again. |
| `rooms_to_erase` | room id | Deleted rooms of which something may still be stored. No value. |
| every other one | `k` | A projection's table: keys and values as bytes, `k` and `v`. It is made when something is stored in it for the first time. |

The row number of a message is the number of its room and, below that, a running number in
the room, in the order in which messages were saved. So a page of a room is a few rows next
to each other. No such number is given twice (test:
`store::messages::tests::a_room_counts_its_messages_and_never_gives_a_number_twice`). A
message id of the usual form (`msg_` and 32 hex digits) is stored as its 16 bytes.

The tables with long rows (`LONG_ROWS` in `schema.rs`) have row numbers and a separate
tree of keys; the others are `WITHOUT ROWID`.

A change of the layout: raise `SCHEMA_VERSION`, bring files of the layout before up to
it in one transaction at the start, and keep a file of that layout as a fixture. A
folder that has been brought up cannot go back to the older build, except over the files
of §5.

**Layout 1** had every message twice, as a record in postcard: by its id, and by room and
time. The first start of a newer build writes the messages anew, compares each one, and
only then drops the old tables, all in one transaction (`import/old_messages.rs`; tests:
`import::tests::messages_of_the_first_layout_get_the_new_form_at_the_next_start`,
`import::tests::a_message_that_cannot_be_read_stops_the_new_form_and_changes_nothing`,
`import::tests::a_power_cut_while_messages_get_their_new_form_loses_nothing`). How long each
room keeps its messages was in a file beside the database until then
([MESSAGE_RETENTION.md](../features/MESSAGE_RETENTION.md#the-file-of-older-versions)).

**Layout 2** had no `server_notes`. What is in it was in `e2ee_state.json` and
`conversation_hidden.json`, beside the database. The first start of a newer build brings
them in, once, each file in one change (`moved_files.rs` in the server). Until then every
question about such a list gets an error, never "there is none" (tests:
`projections::server_notes::tests`, `moved_files_contract` in the server). To move another
file the same way: name its lists there, raise `SCHEMA_VERSION`, so that no older build
opens a database it would read without them, and add the file to `moved_files.rs`.

## 3. Numbers

Every change has a number (`commit_seq`), without gaps, in the order in which they were
saved. It is written in the same transaction as the change. A number is never given
twice (tests: `tests::store_flow::numbers_go_on_after_a_restart`,
`tests::store_flow::numbers_stop_at_the_limit`). Account numbers are such numbers: an
account has the number of the change that made it. When only the database was put back
from a backup, files beside it can name newer accounts; the next number is then above
those (`WabiDbConfig::numbers_in_use`).

## 4. Records

What a row with a key and a value holds is a record in [postcard](https://docs.rs/postcard)
(some are JSON). The older ones have no version; every type has had one since November 2026.

### 4.1 The version of a record

| Offset | Size | Field | Notes |
|---|---|---|---|
| 0 | 10 | marker | `0xFF` ten times |
| 10 | 4 | tag | four ASCII bytes that name the type, for example `MESG`, `USER`, `CMEM` |
| 14 | 1 | version | the layout of this type, from `1` |
| 15 | varies | payload | the record in postcard, in that layout |

(tests: `format::versioned::tests::header_layout_is_marker_tag_version_payload`,
`tests::golden_records::every_durable_record_is_versioned`.)

- A record from before the header is plain postcard and still reads (tests: one
  `tests::golden_records::golden_*` for each type, with the bytes that the old encoder
  wrote; `import::tests::old_records::records_without_a_version_still_read_as_they_did`).
- The marker cannot begin such a record. Each of these types starts with a string or
  a whole number, and ten `0xFF` bytes are neither (test:
  `format::versioned::tests::largest_legacy_varints_do_not_start_with_the_marker`). A
  type that starts with a raw byte, a float or an array of fixed size is not covered by
  this.
- Another tag, an unknown version, half a header, or bytes left over is an error, not
  a guess (tests: `format::versioned::tests::wrong_tag_is_an_error`,
  `unknown_version_is_an_error_naming_the_version`, `truncated_header_is_an_error`,
  `versioned_payload_must_be_fully_used`).

**To change the fields of a record:** capture golden bytes from the encoder first, keep
the old layout as a struct of its own, raise the version, and keep a decoder for every
version ever written (test of the pattern:
`format::versioned::tests::older_version_dispatches_to_its_own_decoder`). An older build
cannot read a record of a newer version.

Types with more than one version write the lowest one that holds what the record has,
so most rows stay as they were:

| Type | Version | What it adds |
|---|---|---|
| message (`MESG`), only in layout 1 and in folders with a log | 2 | the pin, the message it answers, the addresses of GIFs and emoji, marked references |
| album item (`ALIT`) | 2 | the account that added it |
| album item | 3 | that the picture is a spoiler |

(tests: `tests::golden_records::golden_message_record_v2`,
`golden_album_item_record_v2`, `golden_album_item_record_v3`;
`import::tests::old_records::old_and_new_versions_of_a_record_live_side_by_side`.)

## 5. A folder of an older version

The first start brings it over, once (`core/crates/wabidb/src/import`). It fills
`wabi.sqlite3.new`, compares every row that was saved in a table with the old files, checks
the new file, syncs it and only then gives it its name. Until that moment the old files are
not touched: after a power cut, with a full disk, or when something cannot be read, they are
what they were (tests in `import::tests`:
`every_row_arrives_whatever_is_left_of_the_older_files`,
`a_power_cut_at_any_moment_of_the_move_loses_nothing`,
`a_full_disk_leaves_the_older_files_as_they_were`,
`what_cannot_come_over_whole_is_refused_and_stays_as_it_was`).

Messages, channels and members come out of `projections/read-model.sqlite3`, all other
tables out of `projections/snapshot.json`. After an ordinary end both have everything. After
any other, the changes that are newer come from the log, as the version before did it at
every start. Files of that read model from 12 November 2026 on are used. Until 28 December
they kept every version of an edited message and the text of deleted ones; that is erased
after it was compared (test: `saved_messages_of_earlier_versions_come_over_without_what_was_deleted`).

A copy that is not whole is noticed. That version wrote the events of a change into
`streams` first and its entry into `global/commit-index` afterwards, and its own start does
not say when an entry is missing. **It reads the files of the index up to the first number
that is missing, and everything after that is gone there, without a word.** The number of
entries in the head of an index file does not tell either: an ordinary end left it as it was.
So the move reads the head of every event and looks for changes that the index does not name.

**The saved tables are not believed either.** Each of the two files names the last change that
is in it. When the version before went on with a hole in its index, its next change got a number
above all others, and both files were saved with that one, without everything from the hole on.
A file that was copied while the server wrote to it can be new in one place and old in another.
So the move reads the log once from its beginning and asks the tables (`import/look.rs`): does
the message have this change or a later one, were the messages before it cleared, has the list
of members this change or a later one, is the room or the account there, or deleted later, does
the account have the last password? The rows of the other tables say nothing that could be
asked. It takes about 40 µs for each change. A change that cannot be read is no doubt here:
most folders have tables that are right. A missing room or account from before a change that
is missing or cannot be read may have been deleted by it, so that is only said.

- All are there: the tables are used.
- One is not, and the log is whole as far as anybody can see: everything comes from the log.
  The server says so at every start, and the old files stay. The log is not whole when the
  tables have a change that the index does not name.
- One is not, and the log is not whole either: refused, see below. With the setting, the side
  with more messages is used as a whole.
- The index does not name it, and it is not there either, although it has events and is not
  one of the last 32 in its place: the version before went on without it. (Its next file of
  the index gets the number after the highest one there is. So when the newest file is lost,
  no number is missing.) The move goes on, names the first of them at every start, and
  everybody is signed out. It is not refused: changes that failed at several starts one after
  the other, with a full disk, look the same.

What is missing in the log matters only when it is newer than the saved tables. Then:

- That version wrote at most 32 changes at once, so a power cut leaves no more than that in
  one place. The move goes on, says what it found at every start, and the old files stay until
  somebody deletes them. An event that is cut off at the end of its file does not count:
  it was never confirmed to anybody.
- More than that between two files of the index, before the first or after the last one, a
  number missing in the names of its files, a damaged entry, a place that the disk cannot
  read, or a log that begins later than it did: a part of it is gone. (Or so many changes
  failed one after the other, while the disk was full for example. The two look the same.)
  The move is refused.
- An event that an entry names is missing or damaged: refused.
- With `WABIDB_ACCEPT_MISSING_CHANGES=yes` the move goes on in these cases as well. A
  change that cannot be read, or does not fit without another one, is left out as a whole,
  and the old files stay for good. One of the lost changes can have been a new password or
  have ended a sign-in, so everybody is signed out, once (row `sign_everybody_out` of
  `about`; the server leaves the marker of a restore).
- The log ends before the saved tables do: whatever came after they were saved is not
  here. The move goes on and says so when both saved files end with the same change, as after
  an ordinary stop, and that version did not write down itself that it had lost its log.
  Otherwise it is refused.
- No change at all, in no file: refused. Every server has some before anybody can sign up
  (`auth_revocations` and `recovery_codes` write one each at the first start), so this is
  what a copy left that broke off. An empty server would belong to whoever comes first. So
  would one without its first changes: when something may be missing, and nobody owns the
  server in what is there or the owner's account is not there, the move is refused, whatever
  the settings say.
- No `wabidb`, or an empty one, beside small files that name accounts: refused before
  anything is made there (`bootstrap_guard::check_beside`).

(tests: `what_the_saved_tables_have_does_not_need_the_log`,
`saved_tables_without_what_they_say_are_not_used`, `nobody_has_everything`,
`tables_that_the_older_version_saved_after_a_hole_are_not_used`,
`a_room_whose_deletion_is_missing_is_no_fault`, `a_bad_place_on_the_disk_is_damage`,
`changes_after_the_saved_tables_are_missed_also_when_nothing_else_is`,
`later_changes_do_without_the_lost_ones`, `the_account_of_the_owner_has_to_arrive`,
`changes_do_not_go_missing_without_a_word`, `who_has_no_other_copy_gets_what_can_be_read`,
`nothing_makes_an_empty_server_of_an_older_folder`, `a_change_that_failed_is_no_reason_for_doubt`,
`saved_tables_without_their_log_come_over_with_a_word`,
`an_older_folder_without_a_change_is_not_taken_for_a_new_server`; in `wabi-server/tests`
`bad_moments_contract.rs::a_data_folder_without_its_database_does_not_become_a_new_server` and
`auth_revocation_recovery_contract.rs::a_move_with_losses_signs_everybody_out_once`; and the
part `index` of `scripts/update-rehearsal` with both programs.)

The old files then go into `before-sqlite/`, with a note that says from which move they
are. The server deletes them when it has run on ten different days since: a computer that
is off most of the time gets as many chances to notice something as one that always runs,
and a clock that is wrong for a day costs nothing. Before that it reads every page and
every row of the database once more. It deletes only what it put there itself, and nothing
when the note is missing or belongs to another move, when something may have been missing,
or when the database is damaged or has a row that cannot be read (tests:
`only_the_files_this_database_was_made_from_are_deleted`,
`the_older_files_stay_when_a_row_cannot_be_read`,
`a_power_cut_while_the_older_files_are_deleted_leaves_none_for_good`). Text that is deleted
in that time is still in them.

When the move is refused, the message says why and names the way out. For most reasons that
is a complete copy of the folder, and only without one the setting above. For a few it is the
version before: start it once more (Git tag `before-sqlite`), stop it without force, and start
this one again.

**The way back.** As long as `before-sqlite/` is there, to the state before the move: stop
the server, move `wabi.sqlite3*` and `projections` away, move the folders out of
`before-sqlite/` to where they were and `storage-manifest.json` last, and start the version
before. The order matters: on a folder that has the manifest and the root key and not one
change, that version starts an empty server. What was written since is lost. The commands are in
[BACKUP_AND_RECOVERY.md](../deployment/BACKUP_AND_RECOVERY.md#the-move-into-one-database).

With everything that was written since: stop the server and run

```
wabi-server --data-dir <data dir> --write-older-files <new folder>
```

It writes the files that version starts from, compares every row, and says what to move
where (test: `import::tests::the_older_version_can_have_everything_back`).
`core/crates/wabidb/tests/fixtures/before_sqlite` holds folders that the version before
wrote, and how they were made.

The test cannot say whether that version really reads those files. So on 30 December 2026
the program built from the last log-based `main` (351164148) was started on them, and
every answer it gave was compared with what the newer one had said:

- on made-up servers, right after the move, after everything had been used on the newer
  version, and after that one had been killed; then forward again
  (`scripts/update-rehearsal`, part `back`);
- on a copy of a server that had been in use for months (`own-data.mjs`).

The same part stops both ways back after every single step and starts both programs on what
is there. Each refuses and changes nothing, or it starts the community; none begins an empty
server.

Nothing was missing and nothing was different. Do this again before a release that changes
`import/back.rs`.
