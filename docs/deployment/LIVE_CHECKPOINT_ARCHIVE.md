# Encrypted live checkpoint archive candidate

**Date:** 2026-09-28  
**Status:** Main Wabi working-tree component. The opt-in [local operator control](OPERATOR_CHECKPOINT_CONTROL.md) starts bounded core exports. No full-instance readiness certificate or promotion protocol is enabled.

[Forty-five selected local checks](../testing/LIVE_CHECKPOINT_ARCHIVE_2026-09-28.md)
cover the core archive, authenticated inbox round-trip, inactive CLI restore,
corruption/refusal cases and existing stopped-backup/boundary regressions.

## Capture contract

An Authority control task first obtains the
[moment of the backup](CHECKPOINT_BOUNDARY.md) outside ordinary request
admission. `InstanceCheckpointBoundary::export_encrypted` consumes it: the
application stands still and the database takes no changes until the files are
copied. It streams an age-encrypted **V2** archive directly to a private temporary
ciphertext file, then publishes a complete file without replacing an existing
output. The only thing written unencrypted on the way is a copy of the database
in `wabidb/copies/`, beside the database itself; it is deleted at the end.

The archive includes the entire configured data and uploads roots, including
unknown regular files and empty directories. Uploads may be a separate root or
a child of data; overlapping/reversed roots are refused. Unknown symlinks,
special files, unsafe paths and non-UTF-8 names are refused.

The explicit differences from source files are:

| Source path | Archive treatment |
|---|---|
| `data/.lock`, `data/wabidb/.lock`, `data/.wabi-secret-publication.lock`, `data/wabidb/.wabi-secret-publication.lock` | Omit process-local coordination files. The new restore directory has no process. |
| `data/tailcat/addr.txt` | Omit the listener's mutable runtime address; a future activated process must produce its own address. |
| `data/wabidb/wabi.sqlite3` | Write the copy that was made for this backup, which is whole by itself. |
| `data/wabidb/wabi.sqlite3-wal`, `-shm`, `wabi.sqlite3.new`, `copies/`, `before-sqlite/` | Omit what belongs to the running database, and the files of the version before SQLite. |
| `data/jwt_secret` | Write the actual running signing secret into the encrypted archive, rather than copying an absent or stale persisted file. |
| `data/wabidb/root_key` | Write the actual running engine bootstrap key into the encrypted archive, rather than copying an absent or stale persisted file. |

Tailcat settings, member keys and audit state are included with the other files.
Export does not change source key files or transport settings. Keys whose
configuration cannot round-trip through the persisted signing-key resolver are
refused. The substitutions and runtime omissions are declared in the protected
header; they are not an allowlist for the rest of the tree.

The header has `schemaVersion` 2 for a backup with the database and 1 for one of a version
that kept a log. Both can be restored. A version from before SQLite reads 1 only and refuses
the other before it unpacks anything. Lists of omitted files that nobody knows are refused.

## Inventory and limits

Every archived entry has a path and type; files additionally carry their size
and SHA-256. A final ordered inventory digest binds entries, file/directory
counts and total file bytes. Age authenticates the encrypted header and stream.
That integrity check does not authenticate the archive's producer: anyone with
the public recipient can encrypt an archive. Offsite recovery must bind the
ciphertext digest to an authenticated receipt from the trusted source. The
protected header's identity/fingerprints alone are not an enrollment proof.
The header holds the number of the last change, the fingerprint of everything in the
database, the name of the root key, the local node identity and the resolved
`ServerConfig`.
That configuration contains secrets and must never be exposed through status
endpoints or ordinary logs.

Before publication, the exporter enumerates the source again and hashes every
copied file again. A changed inventory, file size, modification time or content
refuses publication. This detects changes outside registered participation; it
does not create a transaction with an arbitrary external writer.

The caller supplies positive entry, plaintext-file-byte and inventory-path-byte
budgets and a copy deadline. Enumeration bounds its pending queue before growth.
Copy and revalidation check the deadline between chunks and entries and before
and after publication. An expired deadline discards the attempt. A filesystem call
that does not come back cannot be interrupted; two seconds after the deadline the
server goes on without waiting for it, and the copy, which asks for that at the same
places, is discarded as well. Partial ciphertext is removed on ordinary failure or
panic; a process crash can leave an unreported private temporary file.

The returned receipt contains positions, counts and ciphertext/inventory
digests, with `fullInstanceReady: false`. It contains no secret configuration.

## Inactive restore

The shared snapshot CLI continues to export/read **V1 stopped archives**. Older
restorers reject V2 rather than treating a live archive as an ordinary stopped
copy. The current restorer accepts V2, verifies entry hashes and the inventory
footer, and then opens the restored database: its number, its fingerprint and the root key
must be the ones of the protected header, and SQLite's own check of the file must find
nothing. Otherwise the folder is not published (test:
`core/crates/wabi-server/src/instance_archive/live/tests.rs::a_damaged_database_is_not_restored`).
A backup of a version with a log is checked by that log; its rows are compared when it moves
into a database, or by `verify-inactive`.

It publishes a new private restore directory containing data/uploads and a
private `live-checkpoint.json` with the captured configuration. Paths and
listeners in that configuration describe the source; they are not automatically
applied to the destination.

Every V2 restore receives both `writer-fenced-v1` and `live-checkpoint-v1` before
publication, even when the CLI's `--inactive` flag is omitted. Main Wabi refuses
Authority startup with either marker. The engine also refuses local commands
with the live marker alone. The existing stopped-move activation commands
refuse live checkpoint trees. Removing markers manually is not a promotion
protocol: the copy still has the checkpoint's sign-in key, so every old sign-in
would work again. A fenced engine can be inspected while keeping its write fence.

## Inactive core verification candidate

The current worktree adds `verify-inactive` to the snapshot CLI. It requires
the original encrypted V2 archive, its private age identity and the receipt
obtained through the trusted source's authenticated channel:

```sh
wabi-instance-snapshot verify-inactive \
  --target-root /private/new-restore \
  --input /private/checkpoint.age \
  --identity-file /private/recovery-identity.txt \
  --source-receipt /private/authenticated-source-receipt.json
```

This command holds the lock of the restored folder and leaves both live guards. It does
not start an Authority and does not open the engine; it only reads. It counts and compares:
every table of the database is read, and the fingerprint must be the one of the header. For a
backup of a version with a log it makes the database in a folder of its own beside the
restored one, with every check of the move, and deletes it again.

The verifier hashes the source ciphertext and checks its private header against
the restored metadata. It also recomputes the source's exact ordered whole-root
inventory, including unknown files and empty directories and the substituted
active keys. This catches changed header/configuration, omitted components and
changed bytes. The separately authenticated receipt establishes which source
archive to check; knowledge of the public age recipient alone does not do so.

Every canonical nonrevoked published upload is compared with its recorded metadata,
size and SHA-256. One that is missing or has other bytes was lost on the server before
the backup was made, or could not be read while it was made, because the inventory above
says that the archive holds what was sent. For one that could not be read the archive
holds zeros, and the server said so on its screen and in its log. It is counted
(`publishedUploadsLost`) and does not keep the rest from coming back. Canonical upload
denials must match the registry. An older nonrevoked registered upload without a
canonical publication record refuses verification until the stopped source has a
documented canonical backfill.
Revoked historical bytes are not certified as physically erased. The whole
restore tree is hashed before and after inspection, and inspection repairs
nothing and removes no inactive marker. Creating a missing lock file is the only
intended change.

The support profile is `inactive-live-core-complete-history-v1`. Enabled Lore
(including a persisted addon switch), legacy mesh, runtime plugin directories
and an external blacklist are refused. This checks the bounded captured core;
it does not inspect operator environment files, deployment configuration,
external stores or helper/client private state. Unknown bundled files are
preserved and compared; that does not validate their application semantics.

Default limits are 10,000 files and folders, 64 MiB of files and 60 seconds; the highest
that can be asked for are 100,000, 256 MiB and 300 seconds. Ciphertext is limited to
the file-byte budget plus 2 MiB for archive/encryption framing; depth is 64 and
inventory path bytes are bounded at 4 MiB. The deadline is cooperative between
filesystem operations. Individual synchronous I/O calls cannot be preempted.

PASS reports aggregate positions/counts/digests and matching active-key/guard
checks, with `externalStateVerified: false` and `fullInstanceReady: false`.
REFUSED emits a fixed public reason and no private filenames, configuration,
keys or parser errors. Neither outcome authorizes promotion. Existing V1/V2
restore formats and stopped-move behavior are unchanged.

## Outstanding whole-instance work

An external blacklist path is refused, even when currently empty. Enabled or
active Lore needs an external-store participant and is refused. A configured
log directory inside a captured root is refused because the logging writer is
not admitted canonical work. External diagnostic logs are not community state.

Operator configuration beyond `ServerConfig`, runtime plugins and their stores,
other external services/secrets, deployment/TLS/TURN configuration and helper
re-pairing still require the
[complete inventory](../architecture/INSTANCE_RECOVERY_INVENTORY.md).
Active calls, Live messages and incomplete transfers do not acquire restart
guarantees. An older backup still holds what was deleted after it was made.

The header explicitly keeps `externalStateVerified: false` and
`fullInstanceReady: false`. This component does not complete Gate B. A durable
complete-inventory validation, comprehensive clean
restore validation, unavailable-source promotion/fencing/reseed and measured
recovery objectives remain required. Gate C and D and capacity/privacy gates
remain open.
