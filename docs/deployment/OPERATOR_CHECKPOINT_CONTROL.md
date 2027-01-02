# Local operator checkpoint control

**Updated:** 2026-10-02
**Status:** Main Wabi candidate; acceptance results are recorded separately.
A successful job is an encrypted core archive. `fullInstanceReady` remains
false; these controls do not activate a restored copy.

## Setup

Generate an age identity with `wabi-instance-snapshot keygen --identity-file
/path/to/private-identity.txt`. Keep that private identity on the recovery
computer; only its printed public recipient belongs on the Authority.

The configured data and uploads roots must already exist, including an empty
uploads directory for an Authority with no attachments. Create a dedicated
private checkpoint directory outside both roots:

```sh
mkdir -m 700 /path/to/checkpoints
```

Configure the running Authority:

```sh
WABI_OPERATOR_SECRET=<your-local-operator-secret>
WABI_OPERATOR_PORT=3091   # optional; 3091 is the default
WABI_CHECKPOINT_DIR=/path/to/checkpoints
WABI_CHECKPOINT_RECIPIENT=age1...
```

The operator secret must be at least 24 random characters. Make one with
`openssl rand -hex 32` and put its output in place of
`<your-local-operator-secret>`. The server checks only the length and known
example values, not randomness: a shorter or example value still opens the
door, but the server warns at start, in its log and on stderr (`docker logs`
with Docker), and in the operator status reply. A word, a name or a patterned
phrase is guessable even when it is long. Use only visible ASCII characters
with no space at either end: any other character can never be sent in the
`x-operator-secret` header, so every operator request would get 403. With
Docker, put the line in `.env`, then run `docker compose up -d` (a plain
restart does not re-read `.env`).

Both checkpoint settings are required together. With neither set, ordinary
Wabi remains usable and checkpoint creation reports that it is disabled.
Invalid recipient, nonprivate directory, symlink root, or overlap with source
state refuses configuration. Requests cannot select output paths, recipients,
limits or decryption keys.

| Setting | Default | Meaning |
|---|---|---|
| `WABI_CHECKPOINT_DRAIN_SECONDS` | 15 | Deadline to drain admitted work |
| `WABI_CHECKPOINT_COPY_SECONDS` | 30 | Deadline for copying and checking the database, and once more, counted anew, for encryption, source verification and publication. Also how long the server waits for any other read or write in the checkpoint directory |
| `WABI_CHECKPOINT_MAX_ENTRIES` | 100000 | Archived directory/file count ceiling |
| `WABI_CHECKPOINT_MAX_BYTES` | 1073741824 | Cumulative plaintext file byte ceiling |
| `WABI_CHECKPOINT_MAX_PATH_BYTES` | 16777216 | Cumulative inventory path byte ceiling |
| `WABI_CHECKPOINT_STORAGE_BYTES` | 4294967296 | Stored directory budget including a conservative next-export reserve |
| `WABI_CHECKPOINT_MIN_FREE_BYTES` | 1073741824 | What stays free on the disk with the backups after reserving the export, and on the disk with the data after reserving a copy of the database, from which the backup is made. When both are one disk, it needs room for the two together |
| `WABI_CHECKPOINT_SOURCE_CONTEXT` | 0 | Separate experimental signed-source sidecar; set exactly 1 to enable on Linux |

The checkpoint directory accepts at most 512 regular files. The current
status retains sixteen recent job records in memory. Older artifacts are
retained on disk. Refusals before a backup begins (`storage_budget_failed`,
`checkpoint_uploads_missing`) remain only in memory so repeated
refusals cannot consume more disk with failure records. Explicitly move or remove archives and their matching job
records according to the operator's retention policy. No automatic deletion
of recovery material occurs. Other processes can consume disk after the
headroom check, and synchronous filesystem calls cannot be preempted.

## Create and inspect

`POST /api/operator/checkpoints/` starts a job and returns HTTP 202 with its ID.
`GET /api/operator/checkpoints/` returns enabled state, the active ID and recent
job records. These routes are served only on the operator port, which the
Authority opens on `127.0.0.1` alone when `WABI_OPERATOR_SECRET` is set
(`WABI_OPERATOR_PORT`, default 3091); the main port answers 403 to every
`/api/operator` path. They also require the **actual socket peer** to be
loopback and the `x-operator-secret` header to match `WABI_OPERATOR_SECRET`. A
member token or a forwarded loopback header is insufficient. The door has
no rate limit, because every caller is `127.0.0.1`; the secret's randomness is
what protects it. Use the local
console or SSH to run the request on the Authority computer (inside the
container with Docker), for example
`curl -X POST -H 'x-operator-secret: <secret>' http://127.0.0.1:3091/api/operator/checkpoints/`
(before this change the same request went to the main port, 3001 by default,
which now answers 403). Protect the secret from shell history
and command arguments by supplying it through a private client configuration.

A second creation request while a job runs returns HTTP 409. These routes are
outside the application admission gate so status remains reachable while the
checkpoint owns that gate. Authentication still applies. Responses have
`Cache-Control: no-store, private`.

Phases are `queued`, `draining`, `copying`, `ready`, and `failed`. The server
owns the task after returning 202; disconnecting the requester does not cancel
it or release its guards. The server stands still until the copy is done, but never
longer than the limits above plus two seconds, whatever a disk does. Failure codes
contain no source configuration, keys or exception text; the reason is in the server's
log and on its screen (`docker logs`). A failed job is over at once, and the next one may
begin, also when the disk with the backups does not answer. Then its record cannot be
written either: it is only in the memory of the running server, and later requests fail
with `storage_budget_failed` until that disk answers again. When the copy of the database
is still being written after its limit, the next request fails with
`checkpoint_drain_failed` until that copy has ended. With `checkpoint_uploads_missing`
most of the uploaded files are gone at once, as with a disk that is away: such a backup
would be taken for a whole one, so none is made (`checkpoint_copy_failed` when they went
away during the copy). Files that the server starts without,
because you said that they are gone for good, do not count
([lost files](BACKUP_AND_RECOVERY.md#upload-registry-and-revocations)). An interrupted admitted
application operation still vetoes further checkpoints until restart/recovery.

A completed job produces `<id>.age` and a private `<id>.json` record. Receipts
contain the number of the last change, byte/count values and SHA-256 digests, with
`fullInstanceReady: false`. The decrypted archive contains secret configuration;
status does not. Job records are atomically replaced and synced. On restart,
persisted unfinished jobs become `failed` with `process_interrupted`; restart
never resumes a copy or promotes its output. Completed records are checked
against their ciphertext size and digest; unavailable or damaged archives become
failed with `recorded_archive_unavailable`. A crash can leave private temporary
files or an archive whose final receipt was not published. Inspect those before
retention cleanup; never treat them as recovery-ready merely because they exist.

## Transfer and inactive restore

### Signed source of a backup — optional

With `WABI_CHECKPOINT_SOURCE_CONTEXT=1` the server also writes a separate private
`<id>.source-context.json`. Existing V2 archives, export receipts and job
records keep their existing schema. This file binds the actual paused
community/node/bootstrap identity and the last change to the completed
ciphertext/inventory digest and size, using the community P256 key and a
separate signature domain. It contains no private key, server configuration
or operator path. Allocation knowledge remains `unknown`.

`GET /api/operator/checkpoints/<id>/source-context` is served on the same
operator port and uses the same actual loopback socket peer plus operator
secret as checkpoint creation; account
JWTs, step-up tokens and forwarded loopback headers do not admit it. Retrieval
requires a Ready job whose bounded private persisted record still matches,
valid signed context, and unchanged archive bytes. Missing, corrupted,
interrupted or mismatched material is unavailable. Responses remain private
and uncached. One owned source read is admitted at a time; disconnecting a
caller does not release its filesystem permit early.

The optional sidecar and its temporary publication count toward entry/byte
reserves. A failed enabled signing/publication marks the job failed. A crash
can retain a private temporary file or complete sidecar without a Ready job;
neither is a recovery permission. Retained stages stay quota charged and
need explicit inspection/retention cleanup. Preserve matching archive, job
record and sidecar together. No automatic cleanup or writer activation occurs.

A signature proves historical community-key claims, not current source role,
payload encryption, a verified copy, durable majority or complete recovery.

### Existing protected inbox transfer

Obtain `encryptedArchiveSha256` from the trusted source's job receipt. Bind both
the fetched ciphertext and extraction to that digest:

```sh
wabi-instance-inbox fetch --id <inbox-id> --endpoint <protected-inbox-url> \
  --token-file /path/to/private-inbox-token --output /path/to/fetched.age \
  --max-bytes 4294967296 --expected-sha256 <trusted-source-digest>

wabi-instance-snapshot restore --input /path/to/fetched.age \
  --identity-file /path/to/private-identity.txt --target-root /path/to/new-restore \
  --max-bytes 4294967296 --max-entries 100000 \
  --max-path-bytes 16777216 --timeout-seconds 300 \
  --expected-sha256 <trusted-source-digest>
```

Private nonloopback HTTP requires the inbox's explicit private-transport flag.
Public endpoints require HTTPS. A digest supplied by the inbox itself detects
transfer corruption but authenticates the producer only if it matches the
separately trusted source receipt. Anyone with the public recipient can encrypt
another archive.

Restore budgets apply to both old stopped V1 archives and live V2 archives.
Sizes and cumulative path lengths are checked before writing the corresponding
file/entry; ciphertext size is bounded before extraction; deadline checks occur
between reads and before publication. Failure/unwind cleans the owned private
staging directory. Raising limits is an explicit operator decision. Every live
V2 restore remains inactive and fenced, even without `--inactive`.

The inbox defaults to a 4 GiB per-archive limit, an 8 GiB stored-directory
budget, and 1 GiB of free headroom after reserving the next archive. It accepts
one upload at a time, refuses a second with 429, and refuses insufficient
storage with 507 before allocating a partial file. The receive deadline is
300 seconds; configure `--max-bytes`, `--max-stored-bytes` and
`--min-free-bytes` deliberately for larger instances. These are admission
checks, not an exclusive reservation against unrelated filesystem writers.

The inbox receive path cleans an interrupted owned partial file. Publication
owns its temporary file through hard-link and directory sync even if its caller
disappears. A completed publication followed by a lost response is an uncertain
acknowledgment; verify the immutable stored ID/digest instead of assuming it was
not stored. Network requests have bounded connection/transfer deadlines.

## Remaining recovery requirements

See [the core archive contract](LIVE_CHECKPOINT_ARCHIVE.md) and
[whole-instance inventory](../architecture/INSTANCE_RECOVERY_INVENTORY.md).
External stores/plugins and deployment settings need verified participants;
complete clean-machine state validation, catch-up, durable distributed fencing,
promotion, old-node reseed and client discovery remain prerequisites to Gate B.
