# The moment a live backup is taken

**Status:** Experimental. Used by the opt-in
[local operator control](OPERATOR_CHECKPOINT_CONTROL.md). It says nothing about whether a
restored copy may take over.

A backup of a running server has two parts that must belong to the same moment: the
database, and the files beside it (uploads, settings, keys).
`InstanceCheckpointBoundary::prepare` makes that moment, in this order:

1. **The application stands still.** Requests, socket messages and background work that
   have begun come to their end; new ones wait ([RUNTIME_OPERATION_PAUSE.md](RUNTIME_OPERATION_PAUSE.md)).
   So a file that belongs to a change in the database is on the disk.
2. **The database takes no changes** (`engine.hold_changes()`), also not from work that goes
   past the first step. The changes from before are answered. Reading goes on.
3. **The database is copied** into `wabidb/copies/` by SQLite itself (`VACUUM INTO`), and
   the fingerprint of everything in it is computed from that copy, with a check of every
   page. The copy is private (0600) and goes into the backup as `wabidb/wabi.sqlite3`. It is
   deleted when the backup ends, and one that a crash leaves behind at the next start.

Then the files are copied (`with_files`), and everything goes on when that is done.

A server that takes no changes any more because its disk failed makes no backup: what is on
the disk is not sure enough then. When the check finds damage, the database itself is looked
at as well, and if it is the damaged one, the server takes no changes from then on and says so
in its health.

Three limits, each for itself, so a large database does not count as a server that was too
busy: waiting for what has begun (`WABI_CHECKPOINT_DRAIN_SECONDS`), copying and checking the
database, and copying the files (`WABI_CHECKPOINT_COPY_SECONDS` for each of the two). When one
is over, everything goes on and the backup has failed; its record says which step it was, and
the server's log and its screen (`docker logs`) say why.

**A disk that does not answer holds nobody up for longer than that.** The copying looks at the
time itself; when it cannot, because it waits for a disk, the server goes on by itself two
seconds after the limit. What is copied after that moment belongs to no backup: the copying
finds out and throws it away (test:
`core/crates/wabi-server/tests/instance_checkpoint_contract.rs::everybody_goes_on_when_a_disk_does_not_answer_during_a_backup`).
While everybody waits, nothing is written to the backup's own record either.

There is one copy of the database at a time. When an earlier one is still being made, because
it took longer than its limit, a new backup is refused before anybody has to wait.

Whoever asked for the backup can go away: the guards belong to the copying itself and are
held until it ends or its time is over. A copy that panics leaves the server as it was (test:
`core/crates/wabi-server/tests/instance_checkpoint_contract.rs::a_panicking_copy_leaves_the_server_as_it_was`).

**After an interruption no backup is made.** When admitted work panics or is cancelled in
the middle, nobody knows what it left half done. A running server refuses backups from then
on; after a restart it makes them again.

## What it does not cover

Things that write outside of these two parts: runtime plugins, helper programs, logs, stores
of other services, and whatever an operator changes by hand. The list is in the
[inventory](../architecture/INSTANCE_RECOVERY_INVENTORY.md). What goes into the archive, and
how it is checked, is in [LIVE_CHECKPOINT_ARCHIVE.md](LIVE_CHECKPOINT_ARCHIVE.md).
