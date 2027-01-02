# The engine: how a change gets into the database

For whoever changes `core/crates/wabidb`. What the server can rely on is in
[PERSISTENCE_MODEL.md](../architecture/PERSISTENCE_MODEL.md), the file in
[STORAGE_FORMAT.md](../architecture/STORAGE_FORMAT.md), the tables in
[wabidb-projections.md](wabidb-projections.md).

The engine is a library inside `wabi-server`. It keeps everything in one SQLite file. There
is no log of events: an event is only the form in which a change is described on its way to
the tables, and is gone afterwards.

## The way of a change

```
WdbAdapter            builds the events and a CommandCommit
engine.run_command    hands it over and waits for the answer
writer thread         takes everything that waits, up to 10 ms of work, as one group:
                        BEGIN IMMEDIATE
                        for each command: SAVEPOINT
                          projections::admission::check   is it allowed?
                          projections::admission::apply   each event to its projection
                          a refusal takes back this command alone
                        the number of the last change goes into `about`
                        COMMIT                            the one disk wait
                      then it answers everybody
```

- **Checks and rows are in the same transaction.** A check sees every change before it, also
  the ones of the same group, and nothing comes in between. So a rule that must always hold
  belongs into `admission`, not into the server.
- A refused command has no number. Numbers have no gaps.
- Work of the engine that is not a command (`engine.change_tables`) takes the same way
  without a number.
- A command that erased text is answered after the write-ahead log was emptied too.

## Reading

`engine.projection_state()` gives a `ProjectionState`. Outside of the writer it reads on one
of a few connections and sees what is saved; inside of a projection the same type is the
writer's side and sees the change that is being made. `insert` and `remove` work only there
and return an error anywhere else.

Every read returns a `Result`. **An error is never "there is nothing".** Whoever turns one
into an empty list or into `false` can delete something or let somebody in.

A scan reads a page of rows, gives the connection back, and then calls the closure. So the
closure may read other tables, and somebody else's change can come in between two pages. When
several reads have to fit together, they need one transaction (`ProjectionState::content_fingerprint`
shows how).

Reads are short and block the thread for microseconds. What looks through whole tables goes
into `spawn_blocking`.

## Where things are

| Module | What it does |
|---|---|
| `command` | What the server sends (`CommandCommit`, `EventToWrite`) and gets back. |
| `engine` | Opening and closing, the lock on the folder, holding changes for a backup, the fence. `handlers.rs` lists the projections. `wabi_store.rs` is the trait the server implements. |
| `store::writer` | The thread that writes. |
| `store::state` | `ProjectionState`: tables as keys and rows. |
| `store::readers`, `store::connection` | The connections, and every setting of SQLite. |
| `store::schema`, `store::rows` | The tables that are more than key and value, and their SQL. |
| `store::upkeep`, `store::gaps`, `store::written` | The thread that folds the write-ahead log into the file, and what it overwrites there: old copies of rows that SQLite moved, in the pages that were written. |
| `store::repeats` | Commands with a key are not done twice within a day (in memory, not after a restart). |
| `store::content` | The fingerprint of all rows, for backups. |
| `projections` | What each event does to the tables, and which are allowed (`admission`). |
| `format::versioned` | The version of a stored record. |
| `import` | Folders of the version before. Not touched by anything else. |
| `inspect`, `bin/wabidb-cli` | Looking at a database, also beside a running server. |
| `domain_modules` | Projections from a crate outside of this repository ([DOMAIN_MODULES.md](../architecture/DOMAIN_MODULES.md)). |

`rusqlite` stays inside of the crate. The rest of Wabi knows nothing of SQL.

## Rules

1. **Nothing but the writer changes the file**, and nothing opens it with ordinary file
   functions while the server runs: closing such a file drops SQLite's locks for the whole
   process.
2. **A projection runs on the writer's thread.** No waiting, no network, no clock that
   matters, no reading of every row where a key would do: every other change waits for it.
3. **What is stored in a record is there for good.** Fields change with a new version
   (STORAGE_FORMAT.md §4.1), tables with a new layout of the file (§2).
4. **When the disk fails while saving, the engine stops writing.** Do not try again: after a
   failed sync nobody knows what is on the disk. A full disk is the exception, SQLite takes
   that back itself.
5. **Text that somebody deletes must be in no file any more.** New places for text (a search
   index, a copy) must pass `tests::store_flow::deleted_text_is_in_no_file` too.

## Tests

`cargo test -p wabidb --lib` takes seconds. The ones to know:

- `tests::store_flow`: what a change can rely on.
- `tests::power_cut`: a disk that keeps only what was synced, and a power cut at every one of
  its waits. Everything that was answered must be there.
- `engine::process_lock_tests`: two processes and one folder.
- `import::tests`: folders that the version before wrote (`tests/fixtures/before_sqlite`).
- `tests::golden_records`: the bytes of every record ever written.

`WABIDB_CRASH_AT=before_save` or `after_save` stops the whole process there (feature
`test-harness`), for tests from outside.
