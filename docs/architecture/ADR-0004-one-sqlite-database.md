# ADR-0004: One SQLite database, and no log beside it

- **Status:** Accepted by the owner, 2026-12-28 and 2026-12-30 ("I want the best DB stack. if that means throwing out all wabiDB fine"). One condition: a trial on a copy of a real server passes first. It replaces [ADR-0001](ADR-0001-projection-storage.md).
- **Inputs:** the stack review of 2026-12-28; the measurements below; the audit's list of what the log cost in code and in bugs.

## Context

ADR-0001 kept WabiDB's own encrypted log as the truth and let SQLite hold a copy of it for reading. Two months later:

- Everything was stored several times: in the log, in the index of the log, in `snapshot.json`, in the tables in memory and in the read model. One short message wrote about 200 KB to the disk.
- A change waited for the disk three times, one file after the other.
- Deleting was a separate piece of work. A log keeps what was written, so a deleted text was still in it until a rewrite of old segments, which had to be written and tested as well.
- About half of the engine was code that SQLite has too: segments, recovery after a power cut, compaction, checkpoints, a page cache.

## Decision

`wabi.sqlite3` is the truth, and the only one. There is no log, no journal of events and no second copy to rebuild from. What remains ours is what Wabi needs and SQLite does not have: the checks before a change, the projections, the order of changes and their numbers, and what is told to whoever is connected.

One thread writes. Changes that wait at the same time are saved together with one wait for the disk, and nobody gets an answer before that ([PERSISTENCE_MODEL.md](PERSISTENCE_MODEL.md)).

The numbers it was decided on (28 December, the engine alone, messages per second with a real wait for the disk each time they are saved):

| | WabiDB | SQLite |
|---|---:|---:|
| one person | 415 | 900 |
| 50 rooms at once | 708 | 2,998 |
| 256 people at once | 684 | 3,739 |

A single lookup is slower, 4.3 µs instead of 0.9 µs: the row was in memory, and now it is in SQLite's cache. No request of the app notices either.

## The strongest arguments against, and why we accept them

1. **No history to go back to.** With a log, a table that was wrong could be made again from the events. That was used once: votes in the forum that had counted every press were counted again. *We accept it because* the same log kept what people had deleted. A migration can only use what is in the rows, so a row has to hold what may be needed later (every vote has a row of its own now), and a lost file comes back from a backup.
2. **The data is not encrypted on the disk.** The log was. *We accept it because* the read model and the saved tables next to it already held the same texts in plain form, so whoever had the disk had them. Backups stay encrypted. A server that wants more puts the folder on an encrypted disk.
3. **SQLite does not notice a flipped bit in a page it reads.** The log had a checksum per record. *We accept it because* `wabidb-cli check` looks at the structure, every backup looks at every page and refuses a damaged database, and a file system with checksums (btrfs, ZFS) covers the rest.
4. **Everybody who hosts has to move.** *We accept it because* it happens once, by itself, at the first start. Every row is compared before the old files are put aside, they stay until the server has run on ten different days, and there is a way back for as long as somebody needs it ([BACKUP_AND_RECOVERY.md](../deployment/BACKUP_AND_RECOVERY.md)).

## What would make us look again

- The slowest one in a hundred sends takes 25 % longer than before the change, on the same machine.
- A file grows so large that a copy of it (`VACUUM INTO`) or the upkeep of its write-ahead log is felt by the people on the server.
- One writer is not enough: more than a few thousand changes a second for minutes. A room could then get a file of its own. The place where that would begin exists: the record of which server owns a room (`projections/room_placement.rs`).
