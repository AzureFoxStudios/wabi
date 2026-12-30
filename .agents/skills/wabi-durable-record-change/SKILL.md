---
name: wabi-durable-record-change
description: Use before adding, removing or reordering a field on any record WabiDB persists (postcard records, event payloads, projection rows).
---

# Changing a durable WabiDB record

AGENTS.md golden rule 5: postcard-encoded persistent records need a
compatibility plan. Adding, removing or reordering a field without a versioned
decoder can make stored rows unreadable. The mechanism is
`wabidb::format::versioned` (`core/crates/wabidb/src/format/versioned.rs`),
specified in `docs/architecture/STORAGE_FORMAT.md` §4.1.

**Stop and ask the owner if you are unsure whether stored data stays
readable.** A row that nobody can read any more is lost.

## Is the type durable?

Durable (this skill applies) if any of these hold:

- it has a `RecordFormat::new(*b"TAG", …)` / implements `RecordCodec`
  (`projections/codec.rs`), or appears in
  `tests::golden_records::every_durable_record_is_versioned`
  (`src/tests/golden_records.rs`);
- its bytes go into a row of the database: a projection stores them
  (`state.insert`, or a column in `store/rows.rs`);
- it is an event payload that the move of an older folder still reads
  (`core/crates/wabidb/src/import`): events of the log from before 2027 keep their
  old layouts for good.

An event payload that goes from the adapter to a projection today is not stored, so it
may change together with both. JSON rows and the JSON sidecar files in the data directory
(`docs/deployment/BACKUP_AND_RECOVERY.md` lists them) are persisted too; they
are not on this helper, so keep old rows and files decodable and test with an old one.

Usually transient: request/response bodies, `crates/wabi-core` view types
(`UserView`, `ChannelView`, …; generated into `packages/wabi-protocol`, golden
rule 4), in-memory caches. Grep that the type is not also written to disk
before treating it as transient.

## Checklist (STORAGE_FORMAT.md §4.1)

1. **Capture golden bytes from the current encoder first**, before touching
   the struct. Each converted type has a `tests::golden_records::golden_*`
   test holding the exact legacy bytes as hex (e.g. `CHANNEL_MEMBER_LEGACY`);
   `converted(…)` asserts legacy bytes decode and that the version-1 payload
   equals them ("payload layout changed"). A type without a golden test gets
   one now.
2. **Type not on the helper yet?** If it is missing from
   `every_durable_record_is_versioned`, convert it to `format::versioned`
   (version 1 = today's layout, legacy raw postcard still decodes), with
   golden bytes captured first, before changing any field (AGENTS.md rule 5).
3. **Keep the old layout as its own struct** (e.g. `FooV1`), unchanged.
4. **Bump the version**: write with `versioned::encode(&FORMAT, 2, &value)`.
5. **Keep a decoder for every version ever written**: `versioned::decode`
   with a match on the version (`1 => payload::<FooV1>(…).map(Foo::from)`,
   `2 => payload::<Foo>(…)`) plus the legacy raw-postcard fallback. Pattern:
   `format::versioned::tests::older_version_dispatches_to_its_own_decoder`.
6. **Rows are not rewritten.** Old rows keep their version until something writes them again, so
   every reader meets both for good. Writing the new version only for records that use the new
   field keeps the others as they were (`MESG` and `ALIT` do this).
7. **Columns are something else.** A field that a table keeps in a column of its own
   (`store/schema.rs`: messages, channels, channel members) needs a new `SCHEMA_VERSION` and a
   step that brings older files up (STORAGE_FORMAT.md §2).
8. **Docs**: update STORAGE_FORMAT.md §4.1 (it lists the record types with a
   version 2) and the relevant engine doc in the same PR.
9. **Going back**: let the build that is live now open a database with the new record and write in
   `BACKUP_AND_RECOVERY.md` what it does. `scripts/update-rehearsal/` does it with a made-up
   community and two real programs, there and back, and compares every row.

The change is one-way: a build from before a version cannot read records
written with it. Roll back only with a matching stopped backup
(`docs/deployment/BACKUP_AND_RECOVERY.md`).

## Tests to keep passing

```bash
cargo test -p wabidb --lib golden_records
cargo test -p wabidb --lib old_records
cargo test -p wabidb --lib format::versioned
```

- `import::tests::old_records::*` read records in every layout that was ever written, and
  `import::tests` move folders that the last version with a log wrote
  (`core/crates/wabidb/tests/fixtures/before_sqlite`). Never make those folders again to get a
  test green: they are the evidence that old data still opens.
- `tests::golden_records::every_durable_record_is_versioned`.
- Add: a golden test for the new version's bytes, and a test that version-1 bytes decode into
  the new type.
