# The tables, and what writes them

For whoever adds something that is stored, or changes how. How a change is saved is in
[wabidb-engine.md](wabidb-engine.md).

A **projection** takes events of its types and turns them into rows. It is the only one that
writes its tables. `core/crates/wabidb/src/engine/handlers.rs` lists all of them; the head of
each module in `projections/` says what it keeps.

```rust
pub trait Projection: Send + Sync {
    fn event_type(&self) -> &str;
    fn event_types(&self) -> Vec<&str> { … }   // when it takes more than one
    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()>;
}
```

- An event type belongs to exactly one projection. A command with a type that nobody takes is
  refused.
- `apply` runs inside the transaction of the change. **An error takes back the whole change**, so
  return one when something does not fit, instead of storing half of it or skipping it.
- The event is not kept. What will be needed later has to be in a row.

## Tables

`state.insert(table, key, value)`, `get`, `remove`, `for_each`, `prefix_scan`,
`prefix_scan_reverse`, and `try_prefix_scan`, which ends at the first error. A table is made when something is stored in it for the first time. Keys and values
are bytes, and the rows are in the order of the keys. Reading fifty rows out of a million costs
fifty, so choose a key that begins with what will be asked for.

`remove` is for a row that went away by itself or holds nothing private: old bytes of it stay in
SQLite's log until the next tidying up, an hour at most. **Text that somebody deletes by hand is
taken out with `erase_row`.** Then it is in no file of the database any more when the press is
answered. For a row that stays with less in it: `erase_row`, then `insert`.

Keys of several parts have a length before each text (8 bytes, little-endian), so that `ab`+`c`
is not `a`+`bc`: `[room][page]`, `[room][thread][post]`. All rows of a room are one prefix. The
order *between* rooms means nothing. Numbers that have to be in order are big-endian.

Messages, channels and channel members have tables with columns of their own, because they are
asked for in several ways: by room, by id, by author, by account. The tables are in
`store/schema.rs`, the SQL for messages in `store/messages.rs`, the rest in `store/rows.rs`.

- A message is one row of `messages`. Its row number is the number of its room and a running number
  in the room, so a new one goes to the end and a page is a few rows next to each other. An edit
  replaces the text, a delete removes the row and leaves a line in `deleted_messages` that says who
  wrote it, when it went and why.
- `expires` says when a message goes by itself. The writer fills it in from the room's row in
  `keep_times` when it stores the message, and a later change of the room's time does not touch it.
- Very old rooms can share a message id. By room and id both are found; by id alone it is an
  error, not one of the two (test:
  `projections::message_lookup::tests::legacy_duplicate_ids_preserve_both_rooms_but_fail_id_only_resolution`).

A second table that only helps to find rows (such as `album_by_id`) is written and removed in the
same `apply` as the row it points to. Often an SQL index on a table with columns does it better.

## Records

A value is a record in postcard with a version in front (`format::versioned`), a few are JSON.
Each module has `encode_record`, `decode_record` and `encode_key`. The rules for changing a
record are in [STORAGE_FORMAT.md](../architecture/STORAGE_FORMAT.md) §4.1.

A record that cannot be read is an error, never "there is none". The exception is a list that
people look at, so that one row does not take the others with it: `codec::readable` leaves the row
out and names it in the log. A list that says who may do what is no such list, and a change never
writes over a row that it cannot read. `wabidb-cli check` names all such rows.

## What is checked before anything is stored

`projections/admission.rs` asks these, in this order, in the same transaction as the change:

| Check | What it refuses |
|---|---|
| `room_placement::preflight_room_owner` | The room was given to another server since the caller looked, or the caller names a server that is not this one ([NODE_RUNTIME_IDENTITY.md](../deployment/NODE_RUNTIME_IDENTITY.md)). |
| `workspace_writes` | Wiki, forum, incidents, gallery, Projects, meetings: an event on another room's stream than the record says, or without saying whose room it is when the room has an owner ([WORKSPACE_ROOM_ADMISSION.md](../deployment/WORKSPACE_ROOM_ADMISSION.md)). |
| `room_writes` | The same for messages and reactions. A message id that belongs to another room. A reaction on a message that is not there. |
| `call_sessions::preflight_room_writes` | A call that moves to another room, or a call event for a session nobody began. |
| `room_placement::preflight_command` | An owner change that does not follow the one before (`epoch`). |
| `deleted_rooms::preflight` | A change in a room that was deleted, or in what is noted about its Lore project, whatever let it in before. Only a call that was still on there may end. |
| `auth_revocations`, `recovery_codes` | A sign-out that would become weaker, a recovery code that was used before. |
| `users::preflight_command` | A name that another account has, or one that looks like it. |

A new rule that must always hold goes there. A rule about who may do something stays in the
server.

## Adding a table

1. The record and its key in `projections/<name>.rs`, with `encode_v1`/`decode_v1` and a new
   tag of four bytes. Its golden bytes go into `tests::golden_records`
   (`every_durable_record_is_versioned` finds one that was forgotten).
2. The projection, and its line in `engine/handlers.rs`. The table's line in
   `projections/records.rs`, for whoever goes through all tables.
3. What the rest of the server sees: a type in `domain`, the method in the `WabiStore` trait, its
   implementation in `core/crates/wabi-server/src/adapter`. Copy the write path of the module next
   to it: some streams are the room, some are not.
4. Rows of more than a few hundred bytes: the name into `LONG_ROWS` in `store/schema.rs`, before
   the table exists anywhere.
5. Does a row belong to a room? Then its table goes into `IN_A_ROOM` in
   `projections/deleted_rooms.rs`, with the way to find the rows of one room, and otherwise into
   `NOT_IN_A_ROOM`. The server's test `room_erase_contract` fails for a table that is in neither.
   What happens to the rows when their author is deleted? And when somebody
   deletes one by hand (`erase_row`)?
6. Does it name uploads? `projections/upload_uses.rs` has to find them, or the files are deleted
   while somebody still uses them.
