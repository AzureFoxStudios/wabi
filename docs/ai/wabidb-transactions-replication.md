# WabiDB Transactions

## Transaction system

### ACID properties

**Atomicity**: all events in a transaction are written together or none at all. Burned sequence numbers ensure partial transactions don't consume IDs.

**Consistency**: schema validation at write time through projection handlers. Cryptographic validation (hashes, signatures) on all data.

**Isolation**: single sequencer (`Semaphore(1)`) ensures serializable isolation. Lock-free reads via SkipMap projections. Linearizability barrier ensures read-after-write consistency.

**Durability**: fsync before returning success. Batcher groups commits for efficient fsync while maintaining durability guarantees.

### Crash recovery

1. Lock file validation — ensure only one instance runs
2. Manifest loading — read storage configuration
3. Replay from commit index — rebuild state from durable log
4. Orphan handling — ignore writes not referenced in commit index (Option B)
5. Projection rebuild — use snapshots + post-snapshot journal entries
6. Subscription recovery — re-establish streams and resume from checkpoints

### Crash injection points (for testing)

| Point | Tests |
|-------|-------|
| `crash_before_any_write` | Burned-seq invariant |
| `crash_mid_stream_write` | Orphan skip in multi-stream transactions |
| `crash_before_index_fsync` | Option B recovery (ignore uncommitted writes) |
| `crash_after_index_fsync` | Durability-await correctness |
| `crash_after_projection_update` | Idempotency and replay safety |

### Key tuning parameters

- **Batch size**: commits per fsync (throughput vs latency tradeoff)
- **Batch age**: max time to wait for batch to fill
- **Sync timeout**: how long to wait for fsync completion
- **Sequencer channel size**: buffer for incoming commands
- **Dispatcher channel size**: buffer for projection updates

## Replication

There is none. Copying the log between servers, `/api/sync`, `/api/standby` and
the mesh add-on were taken out on 30 December 2026 (git tag
`takeover-code-2026-12-30`). One Authority holds the state; for a dead computer
there are backups (`docs/deployment/BACKUP_AND_RECOVERY.md`).
