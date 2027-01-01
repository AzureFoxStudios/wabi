# The Lore Addon — A Complete Guide

> **Audience:** You are new to this codebase and have been pointed at the Lore
> addon. This document explains what Lore is, how it fits into Wabi, where every
> piece of code lives, how to turn it on, how the call-recording feature uses
> it, and how to operate and extend it. It is intentionally verbose — read it
> top to bottom once and you should be able to navigate the code with
> confidence.
>
> **Scope of this document:** the server-side Rust addon (`wabi-lore`), its
> REST API, its integration with WabiDB, and the optional frontend call-recording
> → Lore upload feature. It does **not** cover the underlying
> [Lore](https://github.com/EpicGames/lore) CLI/server internals — for those,
> see the upstream Lore project.

---

## Table of Contents

1. [What Lore Is (in plain English)](#1-what-lore-is-in-plain-english)
2. [The Single Most Important Concept: It's Optional and Compile-Time Gated](#2-the-single-most-important-concept-its-optional-and-compile-time-gated)
3. [High-Level Architecture](#3-high-level-architecture)
4. [Where the Code Lives](#4-where-the-code-lives)
5. [Enabling Lore (Build + Config)](#5-enabling-lore-build--config)
6. [Configuration Reference](#6-configuration-reference)
7. [Data Model](#7-data-model)
8. [REST API Reference](#8-rest-api-reference)
9. [The Call-Recording → Lore Integration](#9-the-call-recording--lore-integration)
10. [Restart Rehydration (Why Lore Survives a Server Restart)](#10-restart-rehydration-why-lore-survives-a-server-restart)
11. [Security Model](#11-security-model)
12. [Operations & Runbook](#12-operations--runbook)
13. [Developer Onboarding](#13-developer-onboarding)
14. [Repo Classes, Artist Review Flow, External Mirrors & Git Import](#14-repo-classes-artist-review-flow-external-mirrors--git-import)
14a. [wabi-sync — external editor sync CLI](#14a-wabi-sync--external-editor-sync-cli)
15. [Known Limitations & Future Work](#15-known-limitations--future-work)
16. [Glossary](#16-glossary)

---

## 1. What Lore Is (in plain English)

Lore is a **version-control system for large binary files** — think "Git, but
for CAD models, 3D assets, textures, audio, and video" rather than source code.
It is a separate project (by Epic Games, MIT-licensed) that Wabi *wraps* rather
than reinvents. In Wabi, the **Lore addon** is the bridge between Wabi's
channel/message model and a running Lore server.

Concretely, Lore gives a Wabi **channel** (specifically an "Asset Storage"
channel) the ability to host a **Lore repository** where files get:

- **Full revision history** — every upload creates an immutable revision; you
  can list history, diff two revisions, and roll back.
- **Branching & merging** — parallel lines of work on the same assets.
- **Chunk-level deduplication** — if two files share chunks, they are stored
  once.
- **File locking** — reserve an unmergeable asset (e.g. a `.step` CAD file) so
  two people don't edit it at once.
- **Range-aware downloads** — clients can request byte ranges (important for
  seeking inside large video files).

WabiDB itself only ever stores **metadata** about Lore (which channel owns
which repo, what the latest revision hash is, who committed what). The actual
bytes live in the Lore server. This separation is the whole point: WabiDB stays
a small, fast event log, while heavy binaries live in a system built for them.

---

## 2. The Single Most Important Concept: It's Optional and Compile-Time Gated

If you remember nothing else, remember this:

> **Lore is an optional Rust *server feature* (`--features wabi-lore`).**
> The website stays minimal by default; the desktop app gets the "improved"
> experience only when its server is built with the feature. The shared web
> client just quietly does nothing when the feature isn't there.

What this means in practice:

- **Backend:** The entire Lore API module (`core/crates/wabi-server/src/api/lore.rs`)
  is wrapped in `#[cfg(feature = "wabi-lore")]`. If you build `wabi-server`
  *without* the feature, that module is not compiled at all — the routes don't
  exist, the `AppState.lore_service` field is absent, and there is zero
  runtime cost. We call this "poofing at compile time": the code literally
  vanishes from the binary.
- **Frontend:** The Svelte client is a *single shared bundle* for both the
  website and the desktop (Tauri) app. It cannot be carved up by a compile flag
  the way Rust can. So instead of a feature flag, the client **runtime-guards**
  its Lore behavior: before doing anything Lore-related, it calls the
  `checkLoreHealth` endpoint. If the server doesn't have Lore (404 on `/health`),
  the client silently no-ops. So the "website is minimal / desktop is improved"
  split is really a **server-build split**, not a client split — both clients
  are identical and gracefully adapt to whichever server they talk to.

So when someone says "Lore is enabled on the desktop but not the website," what
they mean is: the desktop is pointed at a `wabi-server` that was compiled with
`--features wabi-lore`; the website is pointed at one that wasn't.

---

## 3. High-Level Architecture

```
                         ┌─────────────────────────────────────────────┐
                         │                wabi-server                  │
                         │                                              │
                         │   WabiDB event store (channels, messages,    │
                         │   members, AND LoreRepoRecord/LoreCommitRecord)│
                         │         │                          │         │
                         │         │                          │         │
                         │   ┌─────┴──────────────┐   ┌───────┴────────┐ │
                         │   │  AppState          │   │  wabi-server   │ │
                         │   │  .lore_service:    │   │  REST API       │ │
                         │   │  RwLock<Option<    │   │  /api/addons/  │ │
                         │   │   Arc<LoreService>>│   │   lore/...      │ │
                         │   └─────┬──────────────┘   └───────▲────────┘ │
                         │         │                              │       │
                         │         │ owns                        │ HTTP   │
                         │   ┌─────┴──────────────┐              │       │
                         │   │  LoreService       │              │       │
                         │   │  (crate: wabi-lore)│              │       │
                         │   │  - in-memory repo  │              │       │
                         │   │    index (HashMap) │              │       │
                         │   │  - wraps `lore` CLI│              │       │
                         │   └─────┬──────────────┘              │       │
                         └─────────┼──────────────────────────────┼───────┘
                                   │ subprocess (Phase 1)         │
                                   │ `lore repo create/write/...` │
                                   ▼                              │
                         ┌──────────────────────┐                 │
                         │  loreserver          │◄────────────────┘
                         │  (immutable CAS +    │   (file bytes, octet-stream)
                         │   mutable branch     │
                         │   store)             │
                         └──────────────────────┘
```

Key takeaways for a newcomer:

1. **`LoreService` is a thin Rust wrapper around the `lore` command-line tool.**
   In *Phase 1* (the current implementation), every Lore operation — create a
   repo, write a file, commit, list, diff, lock — is performed by spawning the
   `lore` CLI binary as a subprocess via `tokio::process::Command`. There is no
   direct Rust-crate dependency on Lore yet. *Phase 2* may replace the CLI
   wrapper with the `lore` Rust crate once its API is stable. This is why the
   `lore_binary_path` config exists: it tells `LoreService` where to find the
   binary.
2. **`LoreService` keeps an in-memory index of repos** (`repos: HashMap<i64,
   LoreRepo>`). This is just a cache for speed; the durable truth lives in WabiDB
   (see §7 and §10).
3. **WabiDB stores Lore *metadata* as events.** When a repo is created, a
   `lore_repo_registered` event is appended; when a file is committed, a
   `lore_commit` event is appended. These feed a projection (`lore_repos`,
   `lore_commits`) that the server can query.
4. **The Lore server holds the bytes.** `LoreService` talks to it over the
   `lore_server_url` (e.g. `lore://localhost:10000`). Whether that server is a
   child process (*embedded*), a sibling container (*sidecar*), or a remote
   instance (*remote*) is a deployment choice — the addon code is the same.

---

## 4. Where the Code Lives

| Component | Path | What it is |
|---|---|---|
| **Lore service (addon crate)** | `core/addons/lore/backend/src/lib.rs` | The `wabi-lore` crate. Defines `LoreService`, `LoreConfig`, `LoreRepo`, `LoreRevision`, `LoreFileInfo`, `LoreRepoSeed`, and all the CLI-wrapping methods. |
| **Server API handlers** | `core/crates/wabi-server/src/api/lore.rs` | Axum routes + handlers (`upload_file`, `download_file`, `snapshot`, branches, **`upload_recording`**, etc.). `#[cfg(feature = "wabi-lore")]`. |
| **Route mounting** | `core/crates/wabi-server/src/api/routes.rs` (line ~56) | `router.nest("/addons/lore", lore::routes(...))` inside `#[cfg(feature = "wabi-lore")]`. This whole router is then nested under `/api` in `main.rs`. |
| **Config types** | `core/crates/wabi-server/src/config.rs` | `LoreAddonConfig` (the `[addons.lore]` TOML block) and the env-var override path in `main.rs`. |
| **AppState field** | `core/crates/wabi-server/src/state.rs` (line ~61) | `lore_service: RwLock<Option<Arc<wabi_lore::LoreService>>>` — also `#[cfg(feature = "wabi-lore")]`. |
| **Service bootstrap** | `core/crates/wabi-server/src/main.rs` (the `if config.lore.enabled` block, ~line 429) | Constructs `LoreConfig`, runs a health check, **rehydrates** repos, and calls `state.set_lore_service(...)`. |
| **WabiDB trait** | `core/crates/wabidb/src/engine/wabi_store.rs` | `WabiStore` trait — the abstract DB interface. Lore methods (`lore_create_repo`, `lore_get_repo`, `lore_commit`, **`list_lore_repos`**) live here. |
| **WabiDB adapter** | `core/crates/wabi-server/src/adapter/mod.rs` | `WdbAdapter` implements `WabiStore`; its Lore methods persist/query the `lore_repos` / `lore_commits` projections. |
| **Lore projection** | `core/crates/wabidb/src/projections/lore.rs` | `LoreRepoProjection` / `LoreCommitProjection` — decode the Lore events into queryable indexes. |
| **Frontend types** | `frontend/src/lib/callRecordingTypes.ts` | `CallRecordingState` (incl. `loreUploadStatus*`), `RecordingArtifactExport.blob`, `RecordingExportResult.mainBlob`. |
| **Frontend core** | `frontend/src/lib/callRecording.ts` | The recording state machine. `stopCallRecording()` triggers the Lore upload. |
| **Frontend Lore helper (NEW)** | `frontend/src/lib/loreRecording.ts` | `uploadRecordingToLoreServer()` — the *only* file in the recording core that touches Lore. Runtime-guarded. |
| **Frontend Lore API** | `frontend/src/lib/api/lore.ts` | `uploadLoreFile()`, `checkLoreHealth()`, `loreUrl()` (exported). |
| **Frontend UI** | `frontend/src/lib/components/CallRecordingPanel.svelte` | Renders the `loreUploadStatus` line. |

A mental model: **the addon crate owns the "what Lore can do" logic; the server's
`api/lore.rs` owns the "how HTTP maps to that logic"; WabiDB owns "what we
remember about Lore"; and the frontend's `loreRecording.ts` owns "when a
recording should be pushed to Lore."**

---

## 5. Enabling Lore (Build + Config)

### 5.1 Build with the feature

```bash
# From the repo root
cargo check   -p wabi-server --features wabi-lore
cargo build   -p wabi-server --features wabi-lore
cargo test    -p wabi-server --features wabi-lore
```

Without `--features wabi-lore`, the Lore module is absent from the binary. This
is the recommended default for a "minimal" deployment.

### 5.2 Configure it

Lore only initializes if **both** of these are true:

1. The binary was built with `--features wabi-lore`, **and**
2. `[addons.lore] enabled = true` in `config.toml` (or `WABI_LORE_ENABLED=1`).

At startup (`main.rs`), the server builds a `LoreConfig`, runs
`LoreService::health_check()` (which runs `<lore_binary_path> --version` in every mode, embedded included, and fails with a message naming the path when it cannot; test: `core/addons/lore/backend/src/lib.rs::tests::health_check_fails_naming_the_path_when_the_binary_is_missing`, and `core/addons/lore/backend/src/lib.rs::tests::health_check_passes_in_embedded_mode_with_a_working_binary` for the passing case), and — only if that passes — stores the service in
`AppState.lore_service`. In sidecar and remote modes it also checks that the configured Lore server accepts a TCP connection (no test). If the CLI is missing or health fails, you'll see:

```
[lore] Health check failed: ... — Lore addon disabled
```

and the server continues without Lore.

### 5.3 The `lore` CLI / server must be available

In *sidecar* or *embedded* mode, the `lore` binary (and a `loreserver`) must be
installed and reachable at `lore_binary_path` / `lore_server_url`. In *remote*
mode, just point `lore_server_url` at your shared server.

---

## 6. Configuration Reference

### 6.1 `config.toml`

```toml
[addons.lore]
enabled                  = false   # Master switch. Off by default.
mode                     = "sidecar"  # "embedded" | "sidecar" | "remote"
lore_server_url          = "lore://localhost:10000"
lore_binary_path         = "lore"   # Resolved via PATH if just "lore"
lore_data_dir            = "/var/wabi/lore"   # Used in embedded mode
default_blob_max_size_mb = 1024
auto_create_repos        = true    # Auto-create a Lore repo when an
                                    # Asset Storage channel is created
recordings_channel_name  = "Recordings"  # Name of the channel that finished
                                         # call recordings are uploaded to
```

All of these are **optional** in the TOML thanks to the struct-level
`#[serde(default)]`; if a key is omitted it falls back to the value shown above
(or `None` for `recordings_channel_name`, which then defaults to `"Recordings"`
in `main.rs`).

### 6.2 Environment-variable overrides

`wabi-server` also reads these env vars (useful for containers / 12-factor
setups). They take precedence over `config.toml`:

| Env var | Maps to |
|---|---|
| `WABI_LORE_ENABLED` | `enabled` (parse as bool) |
| `WABI_LORE_MODE` | `mode` |
| `WABI_LORE_SERVER_URL` | `lore_server_url` |
| `WABI_LORE_BINARY_PATH` | `lore_binary_path` |
| `WABI_LORE_DATA_DIR` | `lore_data_dir` |
| `WABI_LORE_MAX_BLOB_MB` | `default_blob_max_size_mb` |
| `WABI_LORE_AUTO_CREATE` | `auto_create_repos` |
| `WABI_LORE_RECORDINGS_CHANNEL` | `recordings_channel_name` (empty string is treated as "not set") |
| `WABI_LORE_REVCACHE_KEEP` | Not a `LoreConfig` field: `wabi-lore` reads it when the service starts. The number of revisions kept per repo in the revision cache (§8.4a). Default `0` = keep every cached revision. A positive number turns pruning on (test: `core/addons/lore/backend/src/lib.rs::tests::revcache_default_prunes_nothing`, `core/addons/lore/backend/src/lib.rs::tests::revcache_keeps_only_the_newest_revisions_and_pruned_ones_are_not_found`). An unparseable value falls back to `0`. |

---

## 7. Data Model

### 7.1 Channel IDs

Wabi channel IDs are **strings** of the form `ch_{hex}`, e.g. `ch_1a2b3c`. Lore,
however, indexes repos by an **`i64`** channel ID. The conversion is: strip the
`ch_` prefix and parse the remainder as a **base-16 (hex)** integer. You'll see
this in both `channels.rs` (when auto-creating a repo) and `upload_recording`
(when resolving the Recordings channel):

```rust
let lore_channel_id = channel_id_str
    .strip_prefix("ch_")
    .and_then(|hex| i64::from_str_radix(hex, 16).ok())
    ...
```

> **Known quirk:** the *frontend* parses channel IDs with a **decimal**
> `/^ch_(\d+)/` regex in two places (`loreStore.getChannelId()` and
> `LoreChannel.parseChannelId()`). That regex will *not* match a real
> `ch_{hex}` ID. It currently works only because those code paths use the
> numeric ID in other ways or aren't exercised on the hex form. If you touch
> channel-ID parsing, unify it — prefer a single shared helper.

### 7.2 `LoreRepoRecord` (persisted in WabiDB)

Stored under the `lore_repos` projection, keyed by `channel_id` (LE bytes).
Written by `lore_create_repo` on a `lore_repo_registered` event; removed on
`lore_repo_deleted`.

| Field | Type | Meaning |
|---|---|---|
| `channel_id` | `i64` | The Lore-side channel ID (hex of `ch_{hex}`). |
| `repo_name` | `String` | The Lore repo name (e.g. `ch-ch_1a2b3c`). |
| `lore_server_url` | `String` | Where the repo lives. |
| `created_by` | `i64` | User who created it. |
| `created_at_micros` | `i64` | Creation timestamp (microseconds). |

### 7.3 `LoreCommitRecord` (persisted in WabiDB)

Stored under the `lore_commits` projection on each `lore_commit` event.

| Field | Type | Meaning |
|---|---|---|
| `commit_hash` | `String` | The revision hash from Lore. |
| `channel_id` | `i64` | Owning channel. |
| `repo_name` | `String` | Repo the commit landed in. |
| `file_path` | `String` | File affected (e.g. `recordings/foo.webm`). |
| `message` | `String` | Commit message. |
| `author_user_id` | `i64` | Who committed. |
| `timestamp_micros` | `i64` | When. |

### 7.4 In-memory `LoreRepo` (runtime only)

`LoreService.repos` is a `HashMap<i64, LoreRepo>` holding `LoreRepo` structs
(`id`, `channel_id`, `lore_server_url`, `repo_name`, `created_by`,
`created_at`). **This map is not persisted** — it is rebuilt at startup (see
§10). All the API handlers call `lore.get_repo(channel_id)` to find the
`repo_name` they need before shelling out to the CLI.

Since the repo-classes feature (see §14), `LoreRepo` carries three extra
runtime fields that **do not exist on the WabiDB `LoreRepoRecord`**:

| Field | Type | Meaning |
|---|---|---|
| `class` | `RepoClass` | `Native` (default) or `Mirror { upstream_url }` (read-only pointer to an external git repo). |
| `auto_branch_on_upload` | `bool` | When true, every `upload_file` lands on a fresh `uploads/<user>-<ts>` branch instead of the current branch (artist-friendly review flow). |
| `imported_from` | `Option<String>` | The upstream git URL a repo was files-imported from (`import_from_git`). |

These are persisted in a **sidecar state file**, `.wabi-repo.json`, written
into the repo's working tree (not in WabiDB — a new field on the
postcard-encoded `LoreRepoRecord` needs a new record version, see below). On
startup, `load_existing_repos` rehydrates the index from WabiDB *and* overlays
each repo's sidecar file, so class/auto-branch/import provenance survive a
restart. Deleting a repo removes the sidecar (and, for mirrors, the fetch
cache).

---

## 8. REST API Reference

**Base path:** `/api/addons/lore` (the server mounts the API router at `/api`,
and the Lore router at `/addons/lore` within it).

**Auth:** Every endpoint requires a valid `Authorization: Bearer <token>`
(`AuthUser` extractor). Authorization is derived from channel membership/role.

### 8.1 Repo management

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/addons/lore/repos` | Create a Lore repo for a channel (body: `{ channelId, repoName, autoBranchOnUpload? }`). |
| `GET` | `/api/addons/lore/repos/{channel_id}` | Get repo info (incl. `class`, `autoBranchOnUpload`, `importedFrom`). |
| `PATCH` | `/api/addons/lore/repos/{channel_id}` | Update repo settings (body: `{ autoBranchOnUpload }`). |
| `DELETE` | `/api/addons/lore/repos/{channel_id}` | Delete the repo. |
| `POST` | `/api/addons/lore/repos/import` | Files-only git import (body: `{ channelId, name, upstreamUrl }`). Returns repo or `409` (repo exists) / `502` (clone failed) / `400` with the validation reason when the URL is not an acceptable public HTTPS Git URL (test: `core/crates/wabi-server/tests/lore_dependency_errors_contract.rs::invalid_import_url_is_400_with_the_reason`). |
| `POST` | `/api/addons/lore/repos/{channel_id}/external` | Register a read-only external mirror pointer (body: `{ name, upstreamUrl }`). |
| `POST` | `/api/addons/lore/repos/{channel_id}/mirror/refresh` | Invalidate the mirror fetch cache (next read re-fetches upstream). Webhook receiver target. |
| `GET` `PUT` `DELETE` | `/api/addons/lore/repos/{channel_id}/backup` | The Git backup of this project (§14.4a). Owner of the server only. `PUT` body: `{ address, token?, automatic }`. The token is never given back. |
| `POST` | `/api/addons/lore/repos/{channel_id}/backup/run` | Start a Git backup now; answers at once, `GET …/backup` says how it went. |
| `GET` | `/api/addons/lore/repos/{channel_id}/backup/versions` | The versions of the backup, newest first: `{ versions: [{ commit, at }] }`. Owner only. |
| `POST` | `/api/addons/lore/repos/{channel_id}/backup/restore` | Bring one version back into this empty project. Body: `{ commit }`. Owner only; answers at once, as `run` does. |
| `POST` | `/api/addons/lore/repos/{channel_id}/snapshot` | Commit current staged state + record a revision. |
| `POST` | `/api/addons/lore/repos/{channel_id}/change-sets` | Several files as one change, all of it or none (§8.2a). |

> **Mirror repos are read-only pointers.** Every write endpoint on a `Mirror`
> repo (upload, delete, lock/unlock, branch create/merge, snapshot,
> approve/reject) returns **501** `{ "error": "mirror repos are read-only via
> Wabi; browse upstream", "type": "MirrorReadOnly" }`. Reads (list, download,
> history) are served from a lazily-fetched git cache — see §14.3.

### 8.2 File operations

Tests named here are `path::test_name`. Paths: `core/crates/wabi-server/src/api/lore.rs` unit tests are in `tests`; `core/addons/lore/backend/src/lib.rs` unit tests are in `tests`.

| Method | Path | Description |
|---|---|---|
| `PUT` | `/api/addons/lore/repos/{channel_id}/files/{*path}` | Upload/stage a file. **Body is raw bytes** (`application/octet-stream`), with optional `?message=`, `?repo_path=` and `?stageOnly=` query params. Stage-only uploads write the bytes without a commit (test: `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::upload_under_the_cap_commits_a_new_revision_with_the_content_etag` sends `?stage_only=true`, and asserts `staged: true`, the content ETag, no `commit` call and the bytes in the working tree). The query struct also accepts the camelCase spelling `stageOnly` through a serde alias (`core/crates/wabi-server/src/api/lore.rs`, `stage_only`); no test sends `stageOnly`. Optional `If-Match` header for optimistic concurrency (§8.4a). Response: `{ revision, file, etag, pendingReview, reviewBranch, cursor, wdbRecorded }`. The body is streamed after the membership and credential checks (test: `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::slow_upload_body_does_not_hold_membership_or_credential_gates`). A non-member gets 403 before any body byte is read (test: `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::non_member_upload_is_403_before_any_body_byte_is_read`). One byte over the blob limit → 413 and nothing is staged (test: `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::upload_one_byte_over_the_blob_cap_is_413_without_reading_the_rest_and_stages_nothing`). An upload under the cap commits a new revision with the content ETag (test: `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::upload_under_the_cap_commits_a_new_revision_with_the_content_etag`); `wdbRecorded` and `cursor` appear in the response (test: `core/crates/wabi-server/tests/lore_credential_contract.rs::scoped_tool_can_sync_files_but_cannot_bypass_revocation_with_a_cached_download`). A stale `If-Match` → 409 `StaleEtag` carrying the current ETag (unit test of the helper `check_if_match`; no test sends a stale `If-Match` through the route: `core/crates/wabi-server/src/api/lore.rs::tests::if_match_stale_etag_conflicts`). An upload without `If-Match` overwrites (service-level test, two `upload_file` calls to one path; the route is not driven: `core/crates/wabi-server/src/api/lore.rs::tests::upload_download_revision_and_conflict_flow`). An upload to a path the repo's `.wabiignore` excludes answers **422** `path is ignored by .wabiignore` and leaves nothing in the working tree (test: `core/crates/wabi-server/tests/lore_dependency_errors_contract.rs::upload_blocked_by_wabiignore_is_422`); `wabi-sync` reports it as `not uploaded: path is ignored by .wabiignore (422)` (test: `core/crates/wabi-server/tests/wabi_sync_contract.rs::names_the_server_refuses_do_not_abort_the_round`). Uploading `.wabiignore` or `.loreignore` is refused (test: `core/crates/wabi-server/tests/lore_credential_contract.rs::members_cannot_upload_ignore_files_that_hide_the_whole_repo`). |
| `GET` | `/api/addons/lore/repos/{channel_id}/files/{*path}` | Download. Supports HTTP `Range` requests (206), served without a full copy (tests: `core/crates/wabi-server/tests/lore_range_download_contract.rs::range_request_for_1kib_of_a_50mib_file_makes_no_temp_copy`, `core/crates/wabi-server/tests/lore_credential_contract.rs::head_download_changes_immediately_and_missing_file_is_not_found`, `core/crates/wabi-server/src/api/lore.rs::tests::byte_range_parsing`, `core/crates/wabi-server/src/api/lore.rs::tests::streamed_snapshots_preserve_ranges_and_remove_private_files_on_completion_or_disconnect`) and `?revision=` pinning (test: `core/crates/wabi-server/src/api/lore.rs::tests::upload_download_revision_and_conflict_flow`). The handler answers a matching `If-None-Match` with 304 (`api/lore.rs`, `download_file`); no test covers a 304 response. |
| `DELETE` | `/api/addons/lore/repos/{channel_id}/files/{*path}` | Delete a file. Optional `If-Match`. The answer and the history carry the revision it made (test: `core/crates/wabi-server/tests/lore_change_set_contract.rs::two_deletions_are_two_lines_in_the_history`). |
| `POST` | `/api/addons/lore/repos/{channel_id}/lock/{*path}` | Acquire a file lock. A read-only member or another repo's token is refused before any side effect (test: `core/crates/wabi-server/tests/lore_credential_contract.rs::read_only_and_cross_repo_writes_fail_before_file_side_effects`). No test covers a successful acquire or the `locked_by`/`locked_at` response. |
| `DELETE` | `/api/addons/lore/repos/{channel_id}/lock/{*path}` | Release a lock. Same coverage as acquire. |

> **Note on `GET .../files/{*path}`:** a request **without** a `Range` header is served from a private streamed snapshot that is removed when the response completes or the client disconnects (test: `core/crates/wabi-server/src/api/lore.rs::tests::streamed_snapshots_preserve_ranges_and_remove_private_files_on_completion_or_disconnect`). A request **with** a `Range` header does not copy the file: it reads the requested bytes from a confined handle (`LoreService::open_content_for_download`), holding `io_gate` while the handle is opened and, on an ETag cache miss, while it is hashed, but never while bytes stream to the client, and creates no temporary file (test: `core/crates/wabi-server/tests/lore_range_download_contract.rs::range_request_for_1kib_of_a_50mib_file_makes_no_temp_copy`). Wabi's own writers (and the revision cache) replace files by rename, so an open handle keeps showing the bytes it was opened on (test: `core/crates/wabi-server/tests/lore_range_download_contract.rs::rename_replacement_mid_response_completes_with_the_old_bytes`). How the external `lore` program changes working-tree files on branch switch, merge and approve (replace or write in place) is **not verified**; see `docs/testing/LORE_REAL_BINARY_CHECKS.md`. Two guards make the response honest either way. On an ETag cache miss the file is stamped (size, mtime, inode) and hashed while `io_gate` is still held, once per (repo, path, revision) per process; a cache hit hashes nothing (test: `core/addons/lore/backend/src/lib.rs::tests::download_hash_on_a_cache_miss_runs_while_io_gate_is_held`). After the gate is released the stream compares the handle's stamp before and after every 64 KiB chunk and ends the body with an error if the file changed underneath it, so the client gets a broken response, never bytes from two versions (test: `core/crates/wabi-server/tests/lore_range_download_contract.rs::in_place_rewrite_mid_response_ends_the_body_in_an_error`). Its answer for an unsatisfiable or malformed range is still the whole file with 200 (test: `core/crates/wabi-server/tests/lore_range_download_contract.rs::range_forms_keep_their_previous_answers`). The download `ETag` is always the full SHA-256 of the body, for every file size (the sampled `q-` form is only the manifest/`If-Match` etag, below). For a Range request that SHA-256 is computed once per (repo, path, revision) and kept in memory while the file's size, mtime and inode are unchanged; it is not recomputed on later requests, and a replaced file gets a new value (test: `core/crates/wabi-server/tests/lore_range_download_contract.rs::download_etag_is_stable_and_not_recomputed_for_the_same_content`). The first Range request after a server restart for a file hashes it once; the cache is not persisted. A full (no `Range`) download still hashes its own snapshot every time and does not use or fill that cache. Earlier text described a stable cache under `$TMPDIR/wabi-lore-cache/` with a background cleanup task; no such cache exists in the code. Reads pinned with `?revision=` use a per-revision cache (tests: `core/addons/lore/backend/src/lib.rs::tests::test_rev_cache_roundtrip`, `core/addons/lore/backend/src/lib.rs::tests::revision_cache_never_follows_leaf_or_directory_links`, and for a Range read of a pinned revision `core/crates/wabi-server/tests/lore_range_download_contract.rs::pinned_revision_range_reads_the_cached_revision_without_a_copy`); it is unbounded by default and can be bounded with `WABI_LORE_REVCACHE_KEEP` (see §8.4a, "Revision cache behaviour").

**Files that wait and changes by others.** Files staged with `?stageOnly=true` wait for one common commit. An upload, a deletion, a review upload, a new branch or an approval by somebody else leaves them waiting and does not take them along (`core/addons/lore/backend/src/waiting.rs`; tests with the real program: `core/addons/lore/backend/tests/real_lore_binary.rs::files_that_wait_are_not_taken_along_and_stop_nobody`). One case is refused with **423** `WaitsToBePublished`: a file that itself waits cannot be sent to another branch. An upload of exactly the bytes that are there answers 200 with `unchanged: true` and makes no revision.

### 8.2a Several files as one change

`POST /repos/{channel_id}/change-sets` takes new, changed and removed files and makes **one** revision of them. If any
part cannot go in, nothing changes. The body is a zip: `change.json` first, then the files under `files/`.

```json
{
  "message": "What this change is",
  "branch": "uploads/one-idea",
  "remove": ["old/file.txt"],
  "expect": { "README.md": "<etag>", "new.txt": "" }
}
```

- `expect` names what the sender last saw; empty means the file must not exist. One mismatch refuses all of it with
  **409** `StaleEtag` and the names.
- Without `branch` it goes to the project's own branch and needs `lore.commit`, as a snapshot does. With `branch` it goes
  to that review branch, which is made when it isn't there, and needs `lore.stage`. The name is `uploads/` and up to
  80 letters, digits, `-`, `_`, `.`. Sending to the same branch again adds a revision to it. A connect token may do both.
  Approving, merging and putting a branch away need an account sign-in.
- Files that others staged keep waiting. One that waits itself can't go to a review branch (**423**).
- Lore can't put a file in the place of a folder in the same change, and can't remove a path it doesn't know. Such a
  change is refused as a whole with **422** `CannotRecord` and the path
  (`core/addons/lore/backend/tests/real_lore_binary.rs::several_files_as_one_change`).
- Up to 500 files each get a line in the change feed with the revision; more are one line, `*snapshot`.
- The zip may be as large as one file may be, and what it unpacks to four times that, with 20,000 files at most.
- When the server is ended in the middle, the old files are put back when it starts again
  (`core/addons/lore/backend/src/change_set.rs`).

Tests: `core/crates/wabi-server/tests/lore_change_set_contract.rs` with a stand-in that keeps real versions, and
`core/addons/lore/backend/tests/real_lore_binary.rs::several_files_as_one_change` with the real program.

**A project that follows a Git repository:** `scripts/lore_from_git.py` brings a project to an exact commit through this
route, sends only what changed, and stops when somebody changed the project meanwhile.

To keep it in step, start once with `--begin`. Look at `--dry-run --names` before that: files that Git doesn't have are
removed unless `--keep` names them. From then on, run it every few minutes or after every merge with the same `--state`
file, and fetch the repository first, because the script doesn't. Up to 30 waiting commits of the branch (a merge counts as
one, not the commits inside it) go in one by one, each as a change of its own; more than 30 go in as one. When the project is
at that commit already, nothing is sent, and exit code 3 still tells when somebody changed the project. So nobody else
should write to the project's own branch.

It only goes forward: a commit that doesn't contain the one the project stands at is refused, also after the branch was
rewritten. `--back` allows it, and the project's files then become the ones of that commit.

**Work on such a project:** `scripts/lore_review.py send` puts a Git commit onto a review branch of its own, and `take`
makes a Git commit out of it again: the bytes come from Lore, author, time and words from the commit that was sent.
Nothing is merged inside Lore, so the project's own branch only ever follows Git. Links and program marks stay in Git;
Lore can't hold them. Tests of both scripts: `scripts/tests/test_lore_from_git.py`.

### 8.3 History & diff

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/addons/lore/repos/{channel_id}/history` | Repo revision history. |
| `GET` | `/api/addons/lore/repos/{channel_id}/history/{*path}` | File-level history (native repos filter the WDB commit log; mirrors use `git log -- <path>`). |
| `GET` | `/api/addons/lore/repos/{channel_id}/diff/{*path}` | Unified diff of one file between two revisions (`?from=`/`?to=`): `lore diff --source <from> --target <to> <path>`, for mirrors `git diff`. An unknown revision is an error (test: `core/addons/lore/backend/src/lib.rs::tests::a_file_difference_names_both_revisions_and_a_failure_is_an_error`). |

**What's new** is the page of a project that shows this to people: every publish by day with who made it and
which files, newest first. What others published since this person's last visit on this device is marked, and
counted beside the page's name. A file opens its diff in the commit log. When the project has a `changes/`
folder in the format of [Wabi's own change notes](../../changes/README.md), the notes are shown on top, and a
commit that brought a note reads as that note. A mirror has only the newest commit, so there the notes are
most of the page. Check: `frontend/scripts/whats-new-browser-smoke.mjs` (`WABI_SMOKE_LORE` names a real Lore program).

### 8.4 Branch operations

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/addons/lore/repos/{channel_id}/branches` | List branches. |
| `POST` | `/api/addons/lore/repos/{channel_id}/branches` | Create a branch. |
| `POST` | `/api/addons/lore/repos/{channel_id}/branches/{name}/merge` | Merge a branch into the current branch (`lore branch merge`), then sync+push. |
| `POST` | `/api/addons/lore/repos/{channel_id}/review/{name}/approve` | Approve a review branch: merge it into mainline, then archive it (retire). See §14.2. |
| `POST` | `/api/addons/lore/repos/{channel_id}/review/{name}/reject` | Reject a review branch: archive it without merging. See §14.2. |

### 8.4a Optimistic concurrency (ETag / If-Match)

Every file read carries an `ETag`: manifests and the `PUT`/`DELETE` `If-Match` check use SHA-256 of content, `q-…` sampled for files > 4 MiB; the `GET file` download header is always the full SHA-256 (§8.2 note). Every write can carry a precondition:

- `GET file` → response header `ETag`; send `If-None-Match` for a cheap **304**.
- `PUT file` with `If-Match: "<etag>"` → succeeds only if that is still the
  head version; otherwise **409** `{"type": "StaleEtag", "currentEtag": …}`.
  `If-Match: ""` means create-only (must not exist). **No If-Match = last
  write wins** (backwards compatible).
- `DELETE file` accepts the same `If-Match` preconditions.

Uploads over the configured `WABI_LORE_MAX_BLOB_MB` return **413**
`{"type": "BlobTooLarge"}`.

Revision-pinned reads: `GET …/files/{path}?revision=<hash>` serves the bytes
captured at commit time from `<lore_data_dir>/<channel_id>.revcache/<rev>/`
(head reads come from the working tree). Only versions committed through Wabi
are cached — pinned reads of older foreign revisions 4xx honestly.

Revision cache behaviour:

- By default every cached revision is kept and nothing is pruned (test: `core/addons/lore/backend/src/lib.rs::tests::revcache_default_prunes_nothing`).
- With `WABI_LORE_REVCACHE_KEEP=N` (N > 0), after each commit only the newest `N` revisions of that repo stay in the cache (the one just committed always stays). Older cached revisions are deleted for good, because the cache is the only place Wabi reads old revisions from, and `?revision=` downloads of them answer **404** (tests: `core/addons/lore/backend/src/lib.rs::tests::revcache_keeps_only_the_newest_revisions_and_pruned_ones_are_not_found` for the directories and the not-found read, `core/crates/wabi-server/src/api/lore.rs::tests::pruned_revision_reads_map_to_not_found` for the 404 mapping; the HTTP route itself is not driven by a test).
- "Newest" follows the commit order Wabi records in `<channel_id>.revcache/.order`, not file times (test: `core/addons/lore/backend/src/lib.rs::tests::revcache_pruning_follows_recorded_commit_order_not_directory_times`). Revisions cached before that file existed have no recorded order; they count as older than every recorded revision and are ordered among themselves by directory modification time. No test covers that legacy case.
- A snapshot commit hard-links each file whose bytes are unchanged since the previous cached revision, and copies the rest (test: `core/addons/lore/backend/src/lib.rs::tests::snapshot_commit_hard_links_unchanged_files_and_copies_changed_ones`). If the link cannot be made it copies instead (test: `core/addons/lore/backend/src/lib.rs::tests::snapshot_commit_copies_when_the_link_cannot_be_made`, which forces the failure with an existing destination file; a filesystem that does not support hard links is not tested). A single-file upload caches only that file.
- Deleting a repo removes its `<channel_id>.revcache` directory (test: `core/addons/lore/backend/src/lib.rs::tests::delete_repo_removes_the_revision_cache`).

### 8.4b Sync protocol (manifest + change feed)

| Method | Path | Description |
|---|---|---|
| `GET` | `/repos/{channel_id}/manifest` | One call: `{files: [{path, size, status, etag}], headRevision, readOnly}`. |
| `GET` | `/repos/{channel_id}/changes?since=<seq>` | Cursor-ordered per-file feed: `{changes: [{seq, path, action, etag, revision, authorUserId, timestampMicros}], latestSeq}`. `seq` is the WabiDB commit_seq — monotonic, saved per write. One answer holds the oldest 1,000 entries after `since`: ask again with its `latestSeq` until nothing comes. |

Every wabi-mediated upload/delete/snapshot also appends a `lore_file_change`
event (projection `lore_file_changes`) and emits **`lore:file-changed`** to
the channel's socket.io room (`ch_<hex>`) with
`{action, path, etag, revision, authorUserId, pendingReview, cursor}` — this
is what makes the web Code view and remote wabi-sync instances refresh live.

### 8.4c Connect tokens (server-minted)

| Method | Path | Description |
|---|---|---|
| `POST` | `/repos/{channel_id}/connect-tokens` | Mint an opaque token (`{scopes: "read" \| "write"}`). Body returns the plaintext **once**; only its SHA-256 is stored (projection `lore_tokens`). |
| `GET` | `/repos/{channel_id}/connect-tokens` | List unrevoked tokens visible to the caller: full `tokenHash` identifiers, display `tokenHashPrefix`, scopes, user ID and creation time. Never plaintext. |
| `DELETE` | `/repos/{channel_id}/connect-tokens/{token_hash}` | Revoke by exact hash. Legacy 12-hex prefixes work only when unambiguous within the caller's authority and requested channel; collisions return 409. |

Tokens authenticate as `Authorization: Bearer wblore_…` on explicitly opted-in
repository-data routes, and on the status probe `GET /api/addons/lore/health`
(§8.5), which `wabi-sync login` and `wabi-sync status` call. They are **not
account logins** and cannot be used
for core account APIs, token creation/listing/revocation, repository lifecycle
or configuration, branch administration,
binding/promote/recording operations, or signed-download URL minting (401).

Within the exact channel for which the token was minted:

- `read` allows repository info, listing/manifest/archive, downloads, changes,
  history/diffs and branch listing.
- `write` (stored as `read,write`) additionally allows uploads, staging, deletes,
  locks/unlocks and snapshots. The user's current role still gates each action;
  an Artist token does not gain Developer commit authority.
- A valid token aimed at another channel or a read-only token used on an
  opted-in write route gets 403 with an explanatory `error` string.
- Revoked/unknown tokens and inactive/deleted/guest principals get 401.
  User-wide/password-change and global revocation floors apply. Ordinary
  single-session logout does not revoke all external-tool credentials.
  Single-token revocations stored under older short-hash session identifiers
  remain effective after upgrading to full-hash identifiers.
- Current explicit membership is required even for owner/admin-issued tokens.
  Removal disables access; a later rejoin can restore it unless the token was
  separately revoked. Deleted channels deny access.

Mint/list/revoke require an account credential, not a connect token. Minting
requires an active registered non-bot account, explicit membership and at least
the `lore.stage` capability. Users can list/revoke their own tokens after losing
it; holders of `lore.admin` can manage others' tokens in channels they can access,
but revoking the token of an account with a staff rank (moderator, admin, owner)
also needs a strictly higher rank: equal rank is refused and nobody revokes the
owner's tokens.
Minting returns `tokenHash` as well as the legacy prefix and one-time plaintext.
The list contains persisted unrevoked records, which may already be unusable
because of role changes or account-wide revocation.

The Connect panel reports loading, list failures and revoke failures separately
from an empty list, uses full hashes when supported, and discards responses from
previous channels or closed panels. An explicitly supplied invalid credential
cannot fall back to anonymous signed-URL access; signed downloads without an
Authorization header remain supported.

See the [credential-boundary work record](../plans/2026-09-07-lore-credential-boundary.md)
for contract tests and verification limits. (The legacy membership snapshot repair it describes was removed in PR 345; memberships are now rebuilt from the log.)

### 8.5 Health

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/addons/lore/guest-access` | Returns `{ "guestFileChanges": true\|false }`: whether guests may change files here. Any signed-in caller. |
| `GET` | `/api/addons/lore/my-access` | Returns `{ "capabilities": [...] }`: the caller's own Lore rights, exactly as the routes enforce them (for a guest none while guests may not change files). It names no role, room, repository or default. The app shows its Lore buttons by it. In `main` since 24 December 2026. |
| `GET` | `/api/addons/lore/health` | Returns `{ "status": "ok" }` when the Lore CLI is reachable. **The frontend calls this to decide whether Lore features should light up.** A 404 here means "Lore not built into this server." Needs a credential this server issued: an account sign-in (a guest login counts), a bot key, or a connect token. A caller with none, or with a made-up or expired one, gets 401 and no status. |

A connect token has no repository in this path, so it is checked as a read of
the repository it was minted for: an unknown or revoked token gets 401, and a
token whose holder is no longer a member of that repository's channel gets 403
(tests: `core/crates/wabi-server/tests/lore_dependency_errors_contract.rs::lore_health_needs_an_account_credential`,
`::lore_health_still_answers_guests_bots_and_connect_tokens`;
`core/crates/wabi-server/tests/wabi_sync_contract.rs::the_reachability_probe_accepts_the_clients_own_token_and_no_other`).

**Dependencies absent at request time.** If `lore` or `git` cannot be started after startup (for example the binary was removed), the request answers **503** `Lore addon dependency missing: <program>` rather than 500; the host path stays in the server log (test: `core/crates/wabi-server/tests/lore_dependency_errors_contract.rs::missing_lore_binary_at_request_time_is_503`; the `git` start failure is covered at the addon level only, test: `core/addons/lore/backend/src/lib.rs::tests::a_git_that_cannot_start_is_a_missing_dependency`). The typed error is `wabi_lore::LoreError` (`DependencyMissing`, `InvalidImportUrl`, `PathIgnored`), mapped in `core/crates/wabi-server/src/error.rs`. Only errors that reach the API still typed are mapped; a few diff/status paths re-wrap errors as text and stay 500 (no test).

### 8.6 Call-recording upload (the special one)

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/addons/lore/recordings` | Upload a finished call recording to the configured **Recordings** Asset Storage channel. |

This is the **only** Lore endpoint that does **not** take a `channel_id` in the
path. Instead:

- **Body:** the raw file bytes (`Content-Type: application/octet-stream`).
- **Query params:** `?filename=...` (destination file name) and
  `?message=...` (commit message). Both optional.
- **Server behavior:**
  1. Reads `recordings_channel_name` from config (default `"Recordings"`).
  2. Scans all channels (via `get_channels_raw`) for one whose `name` matches.
     - If none → **404** `"Recordings channel '<name>' not found"`.
  3. Derives the `i64` Lore channel ID from the `ch_{hex}` string.
  4. Confirms a Lore repo actually exists for that channel
     (`lore.get_repo(...)`). If not → **404** `"... is not an Asset Storage
     channel with a Lore repo"`. (This is the hardening that prevents a
     non-asset-storage channel with the same name from causing an opaque 500.)
  5. Writes the body to a temp file, calls `lore.upload_file(...)` (which runs
     `lore file write` + `lore commit`), then records a `lore_commit` in WabiDB.
  6. Returns `{ revision, file, path }` where `path` is
     `recordings/{filename}`.
- **Why no `channel_id`?** The target is fixed by server configuration, so the
  client doesn't need to know or choose it. This keeps the client simple and the
  operator in control.

---

## 9. The Call-Recording → Lore Integration

This is the headline user-facing feature: when a call ends, the recording is
saved locally *and*, if Lore is available, automatically pushed to the
"Recordings" channel. Below is the full journey, front to back.

### 9.1 Client-side recording (no Lore involved yet)

1. A user starts a recording via `startCallRecording()`
   (`callRecording.ts`). MediaRecorder captures audio/video into `Blob` chunks.
2. On stop, `CallRecordingSession.stop()` resolves each artifact's
   `stopPromise`. The **main** ("mixed") artifact is `exports[0]`.
3. `exportRecordingArtifact(blob, fileName)` saves the file locally (Tauri
   desktop save, or a browser download) **and now also retains the `blob`** on
   the `RecordingArtifactExport` it returns.
4. `stop()` returns a `RecordingExportResult` that includes `mainBlob` — the
   main recording's `Blob`.

> Why carry the blob? Previously the blob was created and immediately discarded
> after the local save. To forward it to Lore, we had to keep a reference. The
> `blob` field on `RecordingArtifactExport` (and `mainBlob` on
> `RecordingExportResult`) is that reference.

### 9.2 The upload trigger

In `stopCallRecording()` (`callRecording.ts`):

```ts
const exported = await session.stop();
const fileName = get(callRecordingState).fileName;
callRecordingState.update(/* ... set status: 'idle', saved paths ... */);

// Optional: auto-upload the main recording to the Lore "Recordings" channel.
if (exported.mainBlob && fileName) {
    void uploadRecordingToLore(exported.mainBlob, fileName);
}
```

`uploadRecordingToLore()` (a private helper in `callRecording.ts`) flips the
state to `loreUploadStatus: 'uploading'`, then awaits
`uploadRecordingToLoreServer(...)` and maps the result to state:

| Outcome | `loreUploadStatus` | Notes |
|---|---|---|
| success | `done` | `loreUploadedPath` set to `recordings/{filename}` |
| channel missing / not asset-storage | `no-channel` | server returned 404 |
| other error | `error` | `loreUploadError` set |
| Lore not present at all | `none` | `checkLoreHealth` failed → silent no-op |

The upload is **fire-and-forget** (`void ...`) so it never blocks the UI.

### 9.3 The isolated helper (`loreRecording.ts`) — the only Lore-aware file

```ts
export async function uploadRecordingToLoreServer(blob, fileName) {
    if (!(await isLoreAvailable())) return { status: 'unavailable' };
    const file = new File([blob], fileName, { type: blob.type });
    const url  = `${loreUrl('/recordings')}?filename=...&message=...`;
    const res  = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: await file.arrayBuffer()
    });
    if (res.status === 404) return { status: 'no-channel' };
    if (!res.ok)            return { status: 'error', message: ... };
    return { status: 'done', path: data.path || fileName };
}
```

Key design points:

- **`isLoreAvailable()` is cached.** The first call hits `checkLoreHealth`;
  thereafter it returns the cached boolean. So a minimal server is probed **once
  per session**, not on every recording.
- **The core recording module stays Lore-agnostic.** `callRecording.ts` imports
  only the `uploadRecordingToLoreServer` function from `loreRecording.ts`. All
  Lore specifics (URL, health check, headers) are sealed inside the helper. If
  you removed `loreRecording.ts`, the recording core would compile and run
  unchanged — it would just never upload.
- **`resetLoreRecordingCache()`** (also exported) clears the cached health
  result — intended to be called on logout / server switch so a stale
  "unavailable" doesn't persist.

### 9.4 The 6-second reset and why it matters

`stopCallRecording()` schedules a `setTimeout(..., 6_000)` that resets most of
the recording state back to `INITIAL_STATE` (clearing the "saved" banner). We
**explicitly preserve** the three `loreUpload*` fields across that reset, so an
upload that's still in flight (or finishes a moment later) stays visible to the
user instead of being wiped by the timer.

### 9.5 UI

`CallRecordingPanel.svelte` renders the status line whenever
`loreUploadStatus !== 'none'` and the call isn't actively recording:

- `uploading` → "Saving recording to Lore…"
- `done` → "Saved to Lore Recordings"
- `no-channel` → "Lore Recordings channel not found"
- `error` → "Lore upload failed: <message>"

### 9.6 Server side

See §8.6. In short: resolve the "Recordings" channel by name, prove it's a real
Lore repo, write the bytes, commit, record the `lore_commit` event, return the
path.

### 9.7 Setup checklist (operator)

1. Build `wabi-server` with `--features wabi-lore` and set
   `[addons.lore] enabled = true`.
2. Create an **Asset Storage** channel named exactly `Recordings` (or whatever
   `recordings_channel_name` is set to). Give it `asset_storage: true` when
   creating it via the API — this auto-creates its Lore repo.
3. Make a call, stop the recording, and watch `CallRecordingPanel` show
   "Saving recording to Lore…" then "Saved to Lore Recordings."
4. Browse the `Recordings` channel's Lore repo (via the Lore UI / API) to see
   `recordings/<timestamp>.webm`.

If step 2 is skipped, the client shows "Lore Recordings channel not found" and
the local save still succeeds — Lore upload is purely additive.

---

## 10. Restart Rehydration (Why Lore Survives a Server Restart)

### 10.1 The problem

`LoreService.repos` is an **in-memory** `HashMap`. It is only populated when
`create_repo` runs — i.e. when an Asset Storage channel is created (at runtime)
or via the `POST /repos` API. **On a process restart, that map starts empty.**
Because every API handler does `lore.get_repo(channel_id)`, an empty map means
`get_repo` returns `None`, and uploads/downloads/etc. would **404 until someone
re-touched the channel**. In other words, Lore "forgot" all its repos after a
restart even though the underlying Lore data on disk was fine.

### 10.2 Why it's safe to fix

The repo registry is **already durably persisted** in WabiDB: `lore_create_repo`
writes a `LoreRepoRecord` into the `lore_repos` projection, and
`LoreRepoProjection::list_repos()` can enumerate them. So we just need to reload
the in-memory map from WabiDB at startup.

### 10.3 The fix (what was implemented)

Four small, surgical changes:

1. **`wabi-store` trait (`core/crates/wabidb/src/engine/wabi_store.rs`):**
   added `async fn list_lore_repos() -> Result<Vec<LoreRepoRecord>>` with a
   default no-op body (`Ok(Vec::new())`). The default means other implementors
   of `WabiStore` (e.g. the in-memory `LocalWabiStore` used in tests) need no
   changes.
2. **`WdbAdapter` (`adapter/mod.rs`):** implemented `list_lore_repos` by
   wrapping the existing `LoreRepoProjection::list_repos(...)`.
3. **`LoreService` (`core/addons/lore/backend/src/lib.rs`):** added a
   dependency-free `LoreRepoSeed` struct (channel_id, repo_name,
   lore_server_url, created_by, created_at_micros) and
   `load_existing_repos(seeds: Vec<LoreRepoSeed>)` which repopulates the
   `repos` map. Using a `Seed` (rather than the wabidb `LoreRepoRecord`
   directly) keeps the addon crate free of any `wabidb` dependency.
4. **`main.rs` (lore init block):** after the health check passes, it calls
   `state.wdb.list_lore_repos()`, maps each record into a `LoreRepoSeed`, and
   calls `service.load_existing_repos(...)` *before* `state.set_lore_service(...)`.

### 10.4 Why not a "lazy fallback"?

An alternative considered was to make `get_repo` fall back to a WDB lookup on a
miss. That adds a projection read on every repo access and still can't recover
lost Lore *bytes* (only the index). Eager rehydration at startup is a one-time
cost, fully covers the restart case, and matches the "WabiDB is the source of
truth" design — so it was chosen over the lazy approach.

### 10.5 Edge cases

- **Lore bytes wiped but WDB record remains:** rehydration restores the *index*,
  but the actual `lore file write` would fail because the repo data is gone.
  This is a data-loss scenario outside the addon's scope; rehydration only
  restores the pointer, not lost content.
- **`LoreRepoId` is regenerated on rehydration.** It was never persisted; it's
  only echoed back in returned `LoreRevision` metadata, so a fresh UUID is
  cosmetically fine.
- **Repos created after startup** still go through `create_repo` and populate
  the map normally — rehydration handles only what existed before the restart.

---

## 11. Security Model

### 11.1 Authentication

Account routes use the normal account access-token extractor. File/history
routes explicitly accept repository-bound `wblore_` connect tokens with exact
read or read/write scopes; the status probe (§8.5) accepts one that is still
good for a read of its own repository. Connect tokens do not authenticate general account,
admin, bot-management or host-operation routes. Both account and repository
denials are checked again after request-body and membership waits. A supplied
invalid credential cannot fall back to an anonymous signed download.

Signed download links bind the channel, user, file, revision (or the head,
when signed without one) and expiry, have at most a one-hour remaining
lifetime, and require current membership. Their signatures use constant-time
verification. They are shareable bearer links for that file;
account logout does not individually revoke an already issued link.

### 11.2 Authorization

Authorization is **channel-scoped**. Tests:

- A member's role limits what they can write, and a member who loses the role or the channel loses write access (test: `core/crates/wabi-server/tests/lore_credential_contract.rs::role_loss_limits_writes_and_missing_membership_prevents_minting_dead_tokens`).
- Promoting a message into a repo requires membership of the target repo's channel (test: `core/crates/wabi-server/tests/lore_promote_membership_contract.rs::promote_requires_membership_of_the_target_repo_channel`).
- Promoting a message from an Announcement channel needs a moderator, admin or owner, whatever Lore role the caller holds (owner's answer 14; in `main` since 22 December 2026; test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::a_member_cannot_promote_from_an_announcement_channel`).
- In a repository bound to an Announcement channel only a moderator, admin or the owner adds, changes or removes content (upload, delete, recording, lock, branch, merge, review approval or rejection, snapshot, mirror, binding, promote into it, repo settings and repo deletion), whatever Lore role the caller holds. Only letting go of a lock stays with the Lore role, and reading is unchanged (owner's answer 14; in `main` since 24 December 2026; test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::a_member_cannot_add_to_a_lore_repo_bound_to_an_announcement_channel`).
- A read-only member, or a token for another repo, cannot write (test: `core/crates/wabi-server/tests/lore_credential_contract.rs::read_only_and_cross_repo_writes_fail_before_file_side_effects`).
- Repo delete and repo PATCH require `lore.admin`; lock/unlock require `lore.lock`; review approve/reject require `lore.approve`; a direct promote requires `lore.commit` (tests: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs`, one test per rule: `repo_delete_and_patch_require_lore_admin`, `lock_and_unlock_require_lore_lock`, `review_approve_and_reject_require_lore_approve`, `stage_only_user_cannot_force_a_direct_commit`).
- Merging a branch requires `lore.approve` as well as the branch gate, so the merge route is not a way around review (test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::merging_a_branch_requires_lore_approve`).
- `POST /repos` on a channel that already has a repo requires `lore.admin`, because it renames the repo, changes its owner and can turn review on (test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::recreating_an_existing_repo_requires_lore_admin`). `POST /repos`, `POST /repos/{channel_id}/link` and `POST /repos/{channel_id}/external` also need `lore.admin` on a channel whose detached repo's files are still on disk, because each picks those files up (fixed in December 2026; test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::recreating_a_detached_repo_needs_lore_admin`). `POST /repos/import` over a channel's existing (empty) repo also needs `lore.admin`, because it adopts that repo and makes the caller its creator, the same as re-creating it; the refusal comes before any clone (fixed in December 2026; test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::importing_over_an_existing_repo_needs_lore_admin`). The handler checks early, and the service checks again against the registration it finds while holding its I/O gate, so a repo created while the import waited is not adopted by a caller who may not take it over (test: `core/addons/lore/backend/src/lib.rs::tests::git_import_does_not_adopt_a_registration_the_caller_may_not_take_over`). `POST /repos/{channel_id}/link` over a channel's existing repo also needs `lore.admin`, because it replaces that repo and makes the caller its creator; this holds for the repo's own creator too, and the refusal comes before any clone (fixed in December 2026; test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::linking_over_an_existing_repo_needs_lore_admin`).
- Deleting or detaching a repo, re-creating it with `POST /repos`, linking over it with `POST /repos/{channel_id}/link`, or importing over its empty registration with `POST /repos/import` also needs a strictly higher staff rank than the account that created it when that account is a moderator, admin or owner; `lore.admin` alone is not enough, and nobody acts on the owner's repo. Bringing back a detached repo carries no rank check, because the creator is not recorded once a repo is detached; whoever brings it back becomes its creator. Revoking another account's connect token follows the same rule (tests: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::deleting_or_taking_over_a_repo_needs_to_outrank_its_creator`, `core/crates/wabi-server/tests/lore_credential_contract.rs::connect_token_revocation_protects_equal_and_higher_staff`).
- Linking takes a single plain repo name (letters, digits, `.`, `_` or `-`, one segment), compared without case. Linking a name that no channel holds needs `lore.admin`. A name bound to another channel needs membership of that channel. A name left behind by a deleted channel can be re-linked only by the owner or an admin. A bound name cannot be linked onto a detached channel's kept files without `lore.admin` (fixed in December 2026; tests: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::linking_a_detached_repo_of_another_channel_is_refused`, `::owner_can_relink_the_repo_of_a_deleted_channel`, `::linking_another_channels_repo_by_an_equivalent_spelling_is_refused`, `::recreating_a_detached_repo_needs_lore_admin`).
- The `open` default policy does not grant `lore.admin` (test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::open_policy_does_not_hand_out_lore_admin`).
- Holders of `lore.approve` and `lore.admin`, and the server owner, pass those gates (test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::holders_of_the_new_capabilities_are_allowed`).
- Registering an external mirror requires channel membership plus the `lore.commit` or `lore.manage-binding` capability. This is read from `core/crates/wabi-server/src/api/lore.rs` (`register_external_mirror`, `can_edit_lore`); no test covers the capability rule. On a channel whose detached repo's files are still on disk it also needs `lore.admin` (test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::recreating_a_detached_repo_needs_lore_admin`). Repo delete and detach go through `delete_repo` and need `lore.admin`, as above. Earlier text said "limited to channel admins", which the code does not say.

**Guests.** A guest cannot change what a repo holds, whatever the default access or the guest's role: no upload, delete, call recording, promotion from chat, snapshot, branch merge, review approval or rejection, import, link to another repo, outside mirror or repo deletion, and (since 23 December 2026, in `main` since 24 December) no new repo or branch, no taking or releasing of a file lock, no repo setting and no link between a chat room and a repo (403 "Guests cannot change Lore files"). The switch "Guests may change files" in the role editor, under Default access, lifts this; the default access and the guest's role then decide as for anybody else. The owner and admins change it. It is stored in `lore_roles.json` as `guestFileChanges`, and it is off when the field is missing or the file cannot be read. Guests still read files. A lock that a guest took while the switch was on is released by a member who may lock files.

**Who sees these settings.** As on GitHub, the people who manage a project see its access settings. After a change the server sends the full role settings (`lore-roles-updated`) to the owner, configured admins and holders of the Admin role. Every other registered member gets `lore-roles-changed` with no content, and a guest gets nothing. The role catalogue the app needs for badges (`role-definitions-updated`, and `roleDefinitions` at sign-in) carries the capability lists and the default policy for the same people only (in `main` since 24 December 2026; tests: `core/crates/wabi-server/tests/lore_role_news_contract.rs`).

Roles are named bundles of capabilities (`lore_roles.json`), assigned through the role editor. The capabilities, and exactly what each one gates:

| Capability | Enforced on |
|---|---|
| `lore.stage` | file upload and delete, recording upload, minting connect tokens, and promoting to a review branch. **This is not review-only:** an upload commits straight to the mainline when the repo's review setting (`auto_branch_on_upload`) is off, which is the default, and a file delete always commits to the mainline. Routing those through review for members without `lore.commit` is *planned* |
| `lore.commit` | promoting with a direct commit; with `lore.manage-binding` (either capability is enough): repo create, link and external mirror registration on a channel with no repo and no kept files; git import into a channel with no repo; snapshot, mirror refresh and branch create on an existing repo; and the first half of the branch merge gate |
| `lore.manage-binding` | setting and deleting channel bindings (see the line above for the routes it shares with `lore.commit`) |
| `lore.lock` | lock and unlock |
| `lore.approve` | review branch approve and reject, and branch merge (together with `lore.commit` or `lore.manage-binding`) |
| `lore.admin` | repo delete (and detach) and PATCH, `POST /repos` over an existing repo, `POST /repos/import` over an existing repo, `POST /repos/{channel_id}/link` over an existing repo, linking (`POST /repos/{channel_id}/link`) a repo name that no channel currently holds, re-creating, linking onto or mirroring over a detached repo whose files were kept, and listing or revoking other users' connect tokens |

Read access is **not** a capability. The repo read routes require channel membership, so a `lore.view` entry on an older stored role is ignored and dropped the next time the role is saved. (`GET /health` needs any credential this server issued, but no channel membership; and `GET /promotes/{message_id}` checks membership only when a promote record exists.) Server owners and admins hold every capability.

A member with no Lore role, or with a role id the store does not know, gets the default policy: `view` grants no capability, and `open` grants every capability except `lore.admin`. `lore.admin` always needs a server owner or admin, or a role that lists it.

A promote without `lore.commit` never commits directly: a request with `"mode": "direct"`, or a binding whose mode is `direct` or `hybrid`, is staged on a review branch instead.

The `upload_recording` endpoint restricts its target to the single configured Recordings channel. It requires the asset-write role, applies the blob cap, and accepts only a single-component filename (tests: `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::view_only_member_recording_upload_is_403_before_any_body_byte_is_read`, `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::upload_one_byte_over_the_blob_cap_is_413_without_reading_the_rest_and_stages_nothing`, `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::recording_filename_with_a_separator_is_rejected_and_writes_nothing`, `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::recording_filename_that_names_no_file_is_rejected_and_writes_nothing`). Earlier text said it refuses (404) anything that is not a real Lore repo; no test covers that, so it is not claimed here.

The worktree uses descriptor-relative file access and rejects symlinks, traversal and internal repository furniture (tests: `core/addons/lore/backend/src/confined_fs.rs::tests::symlink_leaves_directories_and_internal_sidecars_do_not_escape`, `core/addons/lore/backend/src/confined_fs.rs::tests::metadata_is_denied_independently_of_ignore_rules`, `core/addons/lore/backend/src/lib.rs::tests::native_direct_reads_and_uploads_reject_leaf_and_directory_symlinks`, `core/addons/lore/backend/src/lib.rs::tests::test_sanitize_repo_path_rejects_traversal_and_absolute`). Downloads and ZIP archives use private streamed snapshots (tests: `core/crates/wabi-server/src/api/lore.rs::tests::streamed_snapshots_preserve_ranges_and_remove_private_files_on_completion_or_disconnect`, `core/crates/wabi-server/src/api/lore.rs::tests::archive_zips_the_visible_working_tree`, `core/crates/wabi-server/src/api/lore.rs::tests::archive_refuses_a_file_replaced_by_a_symlink_after_listing`); uploads are streamed rather than buffered whole (test: `core/crates/wabi-server/tests/lore_upload_streaming_contract.rs::upload_under_the_cap_commits_a_new_revision_with_the_content_etag`, and the 413 test above). Pinned-revision reads use a revision cache, see §8.2.

Git import and mirror fetch accept public HTTPS targets, reject embedded credentials and private addresses, pin an approved DNS result, disable redirects and ambient Git configuration (tests: `core/addons/lore/backend/src/git_remote.rs::tests::rejects_host_files_protocol_helpers_credentials_and_private_destinations`, `core/addons/lore/backend/src/git_remote.rs::tests::clone_keeps_hostname_but_pins_address_and_disables_redirects_and_host_credentials`). Local paths and `file:` remotes are refused in these API-selected operations (tests: `core/crates/wabi-server/src/api/lore.rs::tests::git_import_refuses_local_source_without_replacing_auto_created_repo`, `core/addons/lore/backend/src/git_remote.rs::tests::rejects_host_files_protocol_helpers_credentials_and_private_destinations`). Wabi has no export or push path to external remotes (the export path was removed in PR 309). Bounded subprocess execution and ambient SSH handling: no test covers them.

### 11.3 Encryption & transport

- The addon talks to `loreserver` over whatever transport Lore configures
  (typically TLS). This is orthogonal to Wabi and handled by the Lore side.
- At rest, Lore's content-addressed store is independent of WabiDB encryption.
- Client-side encryption of recordings before upload is *not* currently
  implemented; uploads go as plaintext bytes over an authenticated channel.
  (Future work — see §15.)

### 11.4 File locks

Unmergeable binary assets can be locked via the lock endpoints. The Lore server
owns lock state; the addon requires channel membership and the `lore.lock`
capability on acquire and release (§11.2).

---

## 12. Operations & Runbook

### 12.1 Health check

```bash
curl -H "Authorization: Bearer $TOKEN" https://your-server/api/addons/lore/health
# -> { "status": "ok" }   (Lore built + CLI reachable)
# -> 404                   (Lore not compiled into this server)
# -> { "status": "error" } (CLI missing / unreachable)
# -> { "status": "disabled" } (Lore compiled in, switched off at runtime)
# -> 401                   (no credential, or one this server does not accept; Lore is compiled in)
```

The **frontend relies on this endpoint** to decide whether to show/attempt Lore
features. If health fails, the client silently disables Lore UI — no errors
surface to the user.

### 12.2 "Recordings aren't uploading"

1. Is the server built with `--features wabi-lore`? (Check `/health`.)
2. Is `[addons.lore] enabled = true` and did the service pass its startup
   health check? (Look for `[lore] Health check failed` in logs.)
3. Does an **Asset Storage** channel named exactly `Recordings` exist? (The
   client shows "Lore Recordings channel not found" if not.)
4. Was that channel created with `asset_storage: true`? (Otherwise no Lore repo
   exists and you'll see the same 404 / "not an Asset Storage channel" message.)
5. After a restart, did rehydration log `Rehydrated N Lore repo(s) from WDB`?
   (If `N = 0` and you expected repos, the `lore_repos` projection may be
   empty — check WabiDB.)

### 12.3 Logs to know

- `[lore] Health check failed: ... — Lore addon disabled` — Lore CLI missing or
  misconfigured (in embedded mode too); server runs without Lore.
- `[lore] Rehydrated N Lore repo(s) from WDB` — startup rehydration succeeded.
- `[lore] Lore addon initialized` — fully up.

---

## 13. Developer Onboarding

### 13.1 Build & test commands

```bash
# Backend, with the addon
cargo check -p wabi-server --features wabi-lore
cargo test  -p wabi-server --features wabi-lore

# The addon crate's own unit tests (config/repo serialization, etc.)
cargo test -p wabi-lore

# WabiDB lore projection + integration tests
cargo test -p wabidb lore

# Frontend type-check (Svelte + TS)
cd frontend && npm run check
```

### 13.2 Adding a new Lore REST endpoint (cookbook)

1. In `core/crates/wabi-server/src/api/lore.rs`, add a handler function. Use
   `lore_service(&state).await?` to get the `Arc<LoreService>` (it 404s/errors
   cleanly if Lore is off). Resolve any `channel_id` from the path/query, look up
   or create the repo via `lore`, and persist metadata with
   `state.wdb.lore_commit(...)` / `lore_create_repo(...)`.
2. Register the route in the `routes()` function (the `Router::new()` chain),
   gated automatically because the whole module is `#[cfg(feature="wabi-lore")]`.
3. If your handler needs new durable state, add a `WabiStore` trait method
   (with a default body) + a `WdbAdapter` impl + a projection, following the
   `lore_commits` / `lore_repos` pattern in `core/crates/wabidb`.
4. Add/update the frontend call in `frontend/src/lib/api/lore.ts` if the client
   needs it.

### 13.3 Key invariants to respect

- **Never store Lore bytes in WabiDB.** Only metadata (repo records, commit
  records) belong in the event log.
- **The `repos` map is a cache.** Always be able to rebuild it (rehydration).
- **Frontend Lore code belongs in `loreRecording.ts`** (for recordings) or
  `api/lore.ts` (generic). Keep `callRecording.ts` Lore-agnostic.
- **Channel IDs are `ch_{hex}` strings** server-side; convert to `i64` via hex
  parse. (And fix the frontend's decimal regex if you work near it — see §7.1.)

---

## 14. Repo Classes, Artist Review Flow, External Mirrors & Git Import

This section documents the repo-classes feature: every Lore repo is either a
**native** repo or a **read-only external mirror**, and native repos can run an
artist-friendly **review flow** where uploads land on review branches, plus a
**files-only git import** path.

### 14.1 Repo classes

A `LoreRepo` has a `class` (`RepoClass`):

- **`Native`** (default) — a full Lore repo owned by Wabi: create/upload/commit/
  lock/branch/merge as documented in §8 (default: test `core/addons/lore/backend/src/lib.rs::tests::test_repo_class_default_is_native`).
- **`Mirror { upstream_url }`** — a read-only pointer to an external git
  repository. Wabi never owns the bytes; it lazily fetches from upstream and
  serves reads. A mirror repo is read-only (test: `core/addons/lore/backend/src/lib.rs::tests::test_lore_repo_read_only`). The HTTP status for a write on a mirror (**501**, `MirrorReadOnly`) is not asserted by a test.

Repos default to `Native` (test: `core/addons/lore/backend/src/lib.rs::tests::test_repo_class_defaults_in_json`). A repo becomes
a mirror only via `POST /repos/{channel_id}/external`. No test covers "only": the route test `core/crates/wabi-server/tests/lore_credential_contract.rs::write_tokens_cannot_manage_repos_or_mint_download_capabilities` shows only that a write-scoped connect token is refused there, and `mirror_manifest_reports_git_head_without_native_commit_events` calls the service method, not the route. I read that `LoreService::register_external_mirror` (`core/addons/lore/backend/src/lib.rs`) is the only non-test place that builds `RepoClass::Mirror`, and that the `/external` handler (`core/crates/wabi-server/src/api/lore.rs::register_external_mirror`) is its only caller. The `class`,
`auto_branch_on_upload`, and `imported_from` fields live in the `.wabi-repo.json`
sidecar in the working tree (see §7.4); that file is never a client file (test: `core/addons/lore/backend/src/lib.rs::tests::native_metadata_is_never_a_client_file_even_with_empty_ignore_rules`). The postcard `LoreRepoRecord`
can gain a field only as a new record version through `wabidb::format::versioned`, keeping the decoder for the old one (AGENTS.md golden rule 5; `docs/architecture/STORAGE_FORMAT.md` §7.1). No Lore record has a version 2.

### 14.2 Artist-friendly review flow

Lore's model of "upload straight to the current branch" is hostile to artists —
an accidental upload pollutes the trunk. The review flow keeps uploads off the trunk:

1. A holder of `lore.admin` (the server owner and admins; the seeded Developer role does not have it) turns it on per repo:
   `PATCH /repos/{channel_id}` with `{ "auto_branch_on_upload": true }` (the handler reads that spelling only; test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::holders_of_the_new_capabilities_are_allowed` sends it as a `lore.admin` holder and as the owner).
2. An Artist uploads as usual (`PUT .../files/{*path}`). With the flag on, the service
   creates a fresh `uploads/{sanitized_username}-{timestamp}` branch, commits the file there, then switches back to mainline, and the response sets `pendingReview` and `reviewBranch`. Test `core/addons/lore/backend/src/lib.rs::tests::review_upload_pins_review_bytes_before_restoring_mainline` shows that, with `auto_branch_on_upload` on and a scripted `lore` stand-in, `upload_file` returns `pending_review`, the revision hash, and the new size and ETag, that the review revision downloads the uploaded bytes, and that a later read of mainline returns the old bytes (or none for a new path). It does not assert the branch name, that a branch is created, or `review_branch`: the stand-in prints a fixed branch list. The `uploads/` prefix of a reported review branch is asserted only on the stage-promote path (test: `core/addons/lore/backend/src/lib.rs::tests::stage_promote_on_an_auto_branch_repo_creates_no_second_review_branch`); the `{sanitized_username}-{timestamp}` suffix has no test and is read from `upload_file`. An ignored upload leaves no bytes and no stray branch (test: `core/crates/wabi-server/src/api/lore.rs::tests::ignored_upload_leaves_no_bytes_and_no_branch_rot`).
3. A reviewer either approves (`POST /repos/{channel_id}/review/{name}/approve`, merge into mainline then archive the branch) or rejects (`.../reject`, archive without merging). Approve and reject require `lore.approve` (test: `core/crates/wabi-server/tests/lore_capability_enforcement_contract.rs::review_approve_and_reject_require_lore_approve`). *No test covers a successful approve or reject against a real Lore CLI, or the archive step.* The routes and service methods exist (`approve_review_branch`, `reject_review_branch`); that part is implemented and untested, not planned.

### 14.3 External mirrors (read-only pointers)

Registering an external mirror records a pointer and creates the WabiDB
`LoreRepoRecord`. No bytes are cloned at registration: no test covers this (the test `core/crates/wabi-server/tests/lore_credential_contract.rs::mirror_manifest_reports_git_head_without_native_commit_events` creates the cache directory itself after registering, then reads the manifest), and I read `LoreService::register_external_mirror` in `core/addons/lore/backend/src/lib.rs`, which saves the repo state and runs no `git`. Reads are served
from a fetch cache:

- The first read triggers a lazy shallow clone of `upstream_url` into
  `<data_dir>/<channel_id>/.mirror-cache`; concurrent reads share one fresh clone, and links and metadata in the upstream are skipped (test: `core/addons/lore/backend/src/lib.rs::tests::mirror_concurrent_reads_share_a_fresh_clone_and_skip_links_and_metadata`).
- Subsequent reads reuse the cache, and a refresh makes the next read re-fetch (test: `core/addons/lore/backend/src/lib.rs::tests::mirror_concurrent_reads_share_a_fresh_clone_and_skip_links_and_metadata` commits to the upstream after the first reads and still reads the old content, then calls `LoreService::refresh_mirror_cache` and reads the new content). No test covers the 600 s `MIRROR_CACHE_TTL_SECS` expiry, or the HTTP route `POST /repos/{channel_id}/mirror/refresh` that calls the refresh method.
- `delete_repo` removing the cache directory: no test covers it.

The shallow clone carries only the tip commit, so mirror history shows
a single revision; refusing diffs on read-only repos is not covered by a test. Mirrors are best used as a "browse upstream" window,
or alongside `import_from_git` (below) to get working history.

### 14.4 Git import (files-only)

`POST /repos/import` (`{ channelId, name, upstreamUrl }`) imports an existing
git repository into a native Lore repo:

1. An empty, auto-created repo for the channel is adopted by a holder of `lore.admin`; a non-empty one is refused and kept, and a repo that already exists returns **409** (tests: `core/addons/lore/backend/src/lib.rs::tests::real_git_import_adopts_empty_auto_created_native_repo`, `core/addons/lore/backend/src/lib.rs::tests::import_refuses_and_keeps_a_detached_non_empty_tree`, `core/addons/lore/backend/src/lib.rs::tests::import_refuses_when_the_existing_path_cannot_be_listed`). The HTTP status itself is not asserted by a test.
2. The upstream is cloned into a temp dir. A clone failure returning **502** with the git stderr: no test covers it. A local-path source is refused without replacing the repo (test: `core/crates/wabi-server/src/api/lore.rs::tests::git_import_refuses_local_source_without_replacing_auto_created_repo`).
3. `.git` is stripped, everything is staged, and one initial commit is made (test: `core/addons/lore/backend/src/lib.rs::tests::real_git_import_adopts_empty_auto_created_native_repo`). Unsafe repository furniture in the source is refused before the Lore CLI runs (test: `core/addons/lore/backend/src/lib.rs::tests::git_import_rejects_unsafe_furniture_before_lore_cli_or_sidecar_write`). Earlier text also said a `.gitignore` is seeded; no test shows that, so it is not claimed.

This imports **files only** — git history, tags, and branches are not carried
over. For a channel that wants the old history browsable, register the same
upstream as an external mirror (`POST .../external`) so the reads come from
upstream while Wabi keeps its own native repo for writes. The upstream URL is
recorded in `LoreRepo.imported_from` (test: `core/addons/lore/backend/src/lib.rs::tests::real_git_import_adopts_empty_auto_created_native_repo`).

### 14.4a Git backup

*Built 27 December 2026 on `local/owner-requests`; not in `main`, not live.*

A project keeps a second copy of its files in a Git repository elsewhere, so that a problem with Lore costs nothing. The owner of the server sets it up in the project's Settings: the https address and an access token of that site.

- Each backup is one commit on top of the last one, in the branch `wabi-backup`. Nothing is ever forced, and no other branch is touched (tests: `core/addons/lore/backend/src/git_backup_tests.rs`, against a real Git server).
- It holds the files as they are now, byte for byte. Lore's own history is not carried over; the history of the backup starts with its first commit.
- With "Back up by itself after changes" it runs a few minutes after a change, and once after a start. After a failure it waits half an hour. "Back up now" runs at once.
- Files over 100 MB are left out where GitHub is the target, because GitHub refuses the whole backup otherwise. The screen names them.
- Only the owner of the server sees, sets up or starts it, and only as a member of the project's channel. The token is in `lore_backups.json` (mode 0600), is sent only to that address, and is never given out again (tests: `core/crates/wabi-server/tests/lore_backup_contract.rs`). When somebody else becomes the owner, backups stand still until that person sets them up.
- Detaching or deleting the project forgets the address and the token. What was sent stays in the other repository.
- A read-only copy of an outside repository (§14.3) is not backed up.

**Bringing files back.** Make a new project (or use one that is empty), and enter the same address and token under Git backup. Wabi sees that the project is empty while the backup holds files, leaves the backup as it is, and offers its versions by date (the newest 200). The chosen one becomes the project's files, byte for byte, and the backup goes on from there. A project that holds files is never written over. To go back to an older version while the old project is still there, remove the backup in the old one first: one repository serves one project.

Without Wabi, `git clone --branch wabi-backup <address>` gives the same files; the project's own `.gitattributes` can change line endings in such a clone.

What does not come back, because it is not in the backup: Lore's own history and other branches, files that Wabi leaves out under `.wabiignore` and `.loreignore` and those two files, empty folders, the mark that a file is a program, files over 100 MB with GitHub, and the project's settings in Wabi.

Tests: `core/addons/lore/backend/src/git_backup_tests.rs::a_backup_comes_back_on_another_server_byte_for_byte`, and the same with the real program (`a_backup_comes_back_with_the_real_lore_program`, run on 27 December 2026 with lore 0.8.6, passed). Not tried yet: a real GitHub repository.

### 14.5 Embedded mode

The default `mode = "embedded"` runs Lore fully offline against a local
working tree. For mirrors this means `git` (not the Lore CLI) does the fetching (test: `core/addons/lore/backend/src/lib.rs::tests::mirror_concurrent_reads_share_a_fresh_clone_and_skip_links_and_metadata`).
Offline repos skip server sync and degrade file locks to a local record; the code logs `offline repo: sync skipped` and `offline repo: file lock degraded (no server)`. No test covers these paths. The `git` binary must be on the server's `PATH` for mirror/import features (tests above run with real `git`); without it those requests answer 503 (see §8.5).

---

## 14a. wabi-sync — external editor sync CLI

`crates/wabi-sync` is a workspace member producing the `wabi-sync` binary: a
folder-level two-way sync daemon between a local directory and a channel's
Lore repo. Because it syncs a plain folder, **any** editor works — VS Code,
Sublime, vim, JetBrains, anything that edits files.

```bash
# 1. One-time setup (token comes from the channel's Connect panel, §8.4c)
wabi-sync login https://wabi.example.com
#    → paste the wblore_… token when prompted

# 2. Bind a folder to a lore channel (accepts ch_e1 / 0xe1 / decimal)
wabi-sync link ch_e1 ~/code/my-project

# 3. Keep it running while you work
wabi-sync watch                # FS events + change-feed polling, debounced
```

One-shot commands: `push`, `pull`, `sync`, `status`, `lock <path>`,
`unlock <path>`.

**How it decides what to move** (three-way, per file):

- Local state: a recursive walk with gitignore-style `.wabiignore` matching,
  plus hard-skips for the link file `.wabi-sync.json` and the state directory
  `.wabi-sync/` (at any depth, so a folder linked inside another keeps its own
  state; a nested one is reported as skipped), conflict copies
  (`<file>.wabi-conflict-<tag>`), `.lore/`, `.git/` and repo sidecars. Other
  names that merely contain `.wabi-conflict-` or `.wabi-sync` sync normally.
- Remote state: the manifest (§8.4b).
- Baseline: the etag each path had at last successful sync, stored in
  `.wabi-sync/state.json` alongside the change-feed cursor.
- Local changed + remote unchanged → PUT with `If-Match: <baseline>`.
- Remote changed + local unchanged → GET (etag-aware, 304 when possible).
- Both changed → **never clobber**: the losing copy is preserved as
  `<path>.wabi-conflict-<etag8>` and the canonical path takes the winner.
- Deleted on one side, unmodified on the other → delete propagates.

The client's etag algorithm is byte-identical to the server's — treat it as a
wire contract. `.wabi-sync.json` (the link) is committed-adjacent; the
`.wabi-sync/` state dir is per-machine and should itself be ignored.

---

## 15. Known Limitations & Future Work

- **Phase 1 = CLI wrapper.** All Lore ops shell out to the `lore` binary.
  Phase 2 may call the `lore` Rust crate directly for lower latency and better
  error handling.
- **`LoreRepoId` is not persisted** (regenerated on rehydration). Cosmetic only.
- **No client-side encryption** of recordings before upload yet.
- **Frontend channel-ID parsing uses a decimal regex** (`/^ch_(\d+)/`) that
  doesn't match real `ch_{hex}` IDs — unify this before relying on it.
- **The Recordings channel must be created manually** by an operator (the
  server 404s if it's missing rather than auto-creating it). Auto-provisioning
  could be added if desired.
- **`get_channels_raw` scans all channels** per recording upload to find the
  Recordings channel by name. Fine at current scale; could be cached or resolved
  once at startup if recording volume grows.
- **Lost Lore bytes + intact WDB record** still 404s at the CLI level
  (rehydration restores only the index). Operational backups of the Lore data
  dir are the mitigation.

---

## 16. Glossary

- **Lore** — the upstream version-control system for large binaries (Epic
  Games). Wabi wraps it.
- **loreserver** — the Lore server process that stores the actual bytes.
- **`LoreService`** — the `wabi-lore` crate's Rust wrapper around the `lore`
  CLI. Lives in `AppState.lore_service`.
- **`lore_repo`** — a Lore repository attached to one Wabi channel.
- **Asset Storage channel** — a Wabi channel of type `lore` ("Asset Storage")
  that can host a Lore repo (typically auto-created when `asset_storage: true`).
- **Recordings channel** — the specific Asset Storage channel (named
  `Recordings` by default) that finished call recordings are uploaded to.
- **`lore_repos` / `lore_commits` projections** — WabiDB indexes that store
  Lore metadata as queryable state.
- **Rehydration** — reloading `LoreService.repos` from WabiDB at startup so Lore
  survives a restart.
- **Feature gate (`--features wabi-lore`)** — the Rust compile-time switch that
  includes/excludes the entire Lore module from the server binary.
- **Runtime guard (`checkLoreHealth`)** — the frontend's check that decides
  whether to attempt Lore features against the current server.
- **`RepoClass`** — a Lore repo's class: `Native` or `Mirror { upstream_url }`
  (read-only external pointer).
- **Review flow / `autoBranchOnUpload`** — repo setting that sends every upload
  to a fresh `uploads/<user>-<ts>` branch for later approve/reject.
- **`lore branch archive`** — the Lore CLI's non-destructive "retire a branch"
  command used to retire review branches after approve/reject.
- **`import_from_git`** — the files-only git import path (`POST /repos/import`).
- **`.wabi-repo.json`** — the sidecar state file in a repo's working tree that
  persists `class`, `auto_branch_on_upload`, and `imported_from` across
  restarts.

---

*This document describes the implementation as it exists today (Lore addon +
call-recording integration + restart rehydration). If you find a mismatch
between this guide and the code, trust the code and update this file.*
