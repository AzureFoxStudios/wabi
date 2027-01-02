---
name: wabidb-engine
description: Use when changing core/crates/wabidb or anything that is stored - a new event or table, a projection, the writer, reads, backups of the database, or the move of older data folders.
---

# Changing the engine

Everything Wabi stores is in one SQLite file, `wabidb/wabi.sqlite3`. One thread writes, every
command is one transaction, and an answer comes when it is on the disk. There is no log of
events, no snapshot and no replay. Whatever still speaks of a sequencer, `.wseg` segments, a
commit index or `snapshot.json` is about the engine before 2027 (Git tag `before-sqlite`).

Read first, they are short:

| For | Read |
|---|---|
| how a change gets into the file, reading, the rules | `docs/ai/wabidb-engine.md` |
| a new event, a table, what is checked before it is stored | `docs/ai/wabidb-projections.md` |
| the file, records and their versions, older folders | `docs/architecture/STORAGE_FORMAT.md` |
| what the server can rely on, what a delete does | `docs/architecture/PERSISTENCE_MODEL.md` |
| the trait between server and engine | skill `wabidb-store-trait` |
| new fields in a stored record | skill `wabi-durable-record-change` |

## Before you call it done

1. **A read error stays an error.** `.ok()`, `unwrap_or_default()` or `if let Ok(…)` on a read
   says "there is nothing", and then something gets deleted or somebody gets in.
2. **No reading of every row** where a key would do. Every other change waits for the writer,
   and a list that is fine with 26 accounts is not with 500,000.
3. **What must always hold is checked in `projections/admission.rs`**, in the transaction, not
   before the command.
4. **New text has a way out**: a delete takes it from every table, and
   `tests::store_flow::deleted_text_is_in_no_file` still passes.
5. **A new kind of row survives**: write, stop, start, read. And the server's test for it does
   not only look at the answer.
6. **The layout of a table with columns, or of the file, changed?** `SCHEMA_VERSION`, a step that
   brings older files up, a file of the old layout as a fixture (STORAGE_FORMAT.md §2).
7. The page that describes it is changed in the same work.

## Tests

```bash
cargo test -p wabidb --lib                            # seconds; the power cuts and the move are in it
cargo test -p wabidb --test domain_modules
cargo test -p wabidb --features test-harness --lib    # also a process that stops in the middle
cargo test -p wabi-server --test <the contract>       # what a user would notice
```

How long a message takes from sending until everybody has it, and what it costs the processor, the
disk and memory: `node scripts/message-speed.mjs --server <release build>`, before and after in
turns, on a machine that does nothing else. GitHub runs it with `--check`, which fails when a
message writes too much to the disk or does not reach everybody. `cargo bench -p wabidb` measures
the engine alone.
