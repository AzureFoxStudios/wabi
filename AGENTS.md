# AGENTS.md — Wabi Orientation for Code/AI Agents

Read this before making non-trivial changes. The canonical product maturity boundary is `docs/PROJECT_STATUS.md`; the deeper code mental model is `docs/architecture/overview.md`. What Wabi is for, and the three questions to ask of any change, are in `docs/VISION.md`.

For design intent and proposed AI participation rules, read [docs/DESIGN_DIRECTION.md](docs/DESIGN_DIRECTION.md). Check implementation and deployment separately.

## What Wabi is

Wabi is a FOSS, self-hosted **communication and collaborative-workspace app for small communities**. The normal deployment is one Rust **Authority** server with an embedded SvelteKit frontend and the embedded **WabiDB** storage engine, which keeps everything in one SQLite database.

A single client can save/switch among multiple independent Wabi servers. **That is not federation.** Servers do not share a global identity database or community state.

Do not quietly change these product boundaries:

- new DMs/groups begin encryption-pending, then use experimental encrypted messages once participant devices are ready; a server-readable fallback requires each sender's explicit choice (for a member's private chat with their own AI that choice is the Allow page), while older rooms keep their earlier policy. This is **not independently verified operator-blind E2EE**. "Experimental" here describes who has reviewed it and what a cheating operator could do, not unfinished code: the path is built, enforced by the server and tested. Read `docs/ENCRYPTION_STATUS.md` before changing or describing it;
- one Authority holds the state of a community: no copy on another running server, no automatic take-over, **no HA**;
- the legacy mesh addon is not the production topology;
- CAD/model features are review/inspection surfaces, **not a CAD editor**;
- open/draft PRs are not shipped features.

## Repository layout

Single root Cargo workspace (`Cargo.toml`):

| Path | What lives there |
|---|---|
| `crates/engineioxide/` | Our copy of the live connection's library, with repairs from later versions. Its `Readme.md` lists what differs; goes away with `socketioxide` 0.19 |
| `crates/wabi-core/` | Protocol types (`UserView`, `ChannelView`, …). `--features ts` runs ts-rs codegen → `packages/wabi-protocol/` |
| `core/crates/wabi-server/` | Authority binary: Axum API, Socket.IO/WebSocket, auth, `WdbAdapter`, helpers/jobs |
| `core/crates/wabidb/` | Embedded engine: one writer, projections, one SQLite file, moving older data folders over (`docs/ai/wabidb-engine.md`) |
| `core/crates/wabi-tui/` | Terminal client |
| `core/addons/` | Curated/compiled integrations; `mesh` material is legacy/compatibility, not current HA |
| `frontend/` | SvelteKit app (adapter-static, Svelte 5 runes), workspace UI, browser clients |
| `src-tauri/` | Tauri native shell |
| `packages/wabi-protocol/` | **GENERATED** TypeScript from `wabi-core`; do not hand-edit as normal source |
| `plugins/` | Packages from the time of the old server. Today's server has no loader for them (`docs/ADDONS.md`) |
| `docs/` | Living docs; dated notes are work history, not the present. Old ones that left `main` are in the branch `docs-archive`. The `docs-history` that older texts name is not on GitHub |

## Core mental model

```text
HTTP / Socket.IO / WebSocket
           │
           ▼
       wabi-server
           │
       WabiStore trait
           │
           ▼
        WabiDB
 command → events → one writer: checks, rows of the projections, commit to the disk
                                  │
                                  └→ response / live push
```

One thread writes, and every command is one transaction of the SQLite file `wabidb/wabi.sqlite3`. An event is only the description of a change on its way there: there is no log of events, and nothing is replayed. The rows are what everything reads. Realtime clients receive snapshots/incremental events from server-owned state.

Message retention (`live` / timed / `forever`) is decided before the durable write path. “Live/not retained” is not E2EE.

## Runtime topology

### Authority

`WABI_SERVER_ROLE=authority` is the normal state-owning runtime.

### Helpers

TURN/SFU/media gateway/tunnel/Tailcat and other scoped helpers solve specific transport/integration jobs. They do not become additional state authorities merely because they are nodes.

### Anchor — experimental

`WABI_SERVER_ROLE=anchor` is a stateless proxy to `WABI_AUTHORITY_URL`. It must not initialize its own community WabiDB. It forwards HTTP and WebSocket connections; how it holds up between real regions has not been measured.

### No second server

Copying the database between running servers and electing a new Authority were experiments. They were taken out on 30 December 2026 and are kept under the git tag `takeover-code-2026-12-30`. Do not build them again without a decision of the owner. A dead computer is a case for a backup (`docs/deployment/BACKUP_AND_RECOVERY.md`). See `docs/architecture/SERVER_MESH_PLAN.md`.

## Build / test / run

```bash
# Frontend must be static for Rust embedding
cd frontend
STATIC_BUILD=1 bun run build
bun run check
cd ..

# Backend (frontend/build must exist for embedded build)
cargo build --release -p wabi-server

# Workspace tests
cargo test --workspace
```

Dev ports are normally 5173 for Vite and 3001 for the local backend. Docker exposes host port 3001 by default.

For release/integration changes, use the repository-pinned dependency/toolchain path and inspect CI rather than substituting an arbitrary newer local toolchain.

## Golden rules

These are repository invariants that have caused real regressions when ignored.

1. **Do not switch the frontend minifier to terser.** Existing builds use esbuild because terser previously broke the Svelte store runtime.

2. **Use Svelte 5 runes in modern frontend code.** Follow the patterns already used by the target component; do not introduce a parallel state/navigation architecture because it is easier in isolation.

3. **Preserve message identity end to end.** Backend IDs and client optimistic IDs have deliberate reconciliation rules. Never overwrite a valid `clientMessageId` with `undefined` or collapse keyed optimistic/accepted messages.

4. **`packages/wabi-protocol` is generated.** `cargo test -p wabi-core --features ts` regenerates TypeScript. Do not depend on manual edits surviving codegen. If a compatibility patch is still required, follow the current documented generation workflow rather than editing generated output casually.

5. **Postcard-encoded persistent records require compatibility planning.** Do not add/remove/reorder fields on durable record types without a versioned/dual-decode migration path. A row that nobody can read any more is lost data. The path is `wabidb::format::versioned` (`docs/architecture/STORAGE_FORMAT.md` §4.1): capture golden bytes from the current encoder first, keep the old layout as its own struct, bump the version, and keep a decoder for every version ever written. A record type not yet on that helper gets converted before its fields change.

6. **Lore is an optional external integration, but the Wabi Lore workspace is real product UI.** The backend may depend on an external Lore service/CLI; do not pretend that dependency is bundled. Equally, do not dismiss the existing Wabi workspace as “out of scope” when the task is explicitly about Lore UX/integration.

7. **UI validation needs a real rendering environment.** Historical headless Chromium/Skia limitations have made some screenshot claims unreliable. HTTP/compile tests are not substitutes for real browser/native acceptance when visual/media behavior matters.

8. **Adapter emit/write shapes are not globally uniform.** When adding a WabiDB event through `WdbAdapter`, copy the established pattern in the target module and verify that it is stored and there after a restart. A call that compiles can still bypass the intended durable path. A read that fails is an error, never "there is nothing": otherwise something gets deleted or somebody gets in.

9. **Preserve the advisory lock inode when recovering/deploying.** Current WabiDB holds an OS lock on persistent `data/wabi-server/wabidb/.lock`; PID text is diagnostic and file presence does not mean a live writer. Never unlink that file to admit a writer. Never open `wabi.sqlite3` with other tools while a server runs; `wabidb-cli` may. A root `data/wabi-server/.lock` is legacy and may be removed only after confirming every old process is stopped. Do not run pre-advisory and advisory-lock binaries against one data tree. See `docs/deployment/BACKUP_AND_RECOVERY.md`.

10. **Multi-server client UX is not federation.** Keep credentials/offline state scoped by server/account. Do not add cross-server server-side state sharing as a convenience shortcut.

11. **No fake HA.** Helpers and Anchors do not hold the state. Something is a backup only when a restore of it was tried.

12. **CAD/model boundary: review, inspect, discuss.** DXF/DWG/3MF/STEP/IGES import paths converge into Wabi viewers/review tools. Do not grow a second renderer or editing format when the existing workspace can own the experience. Optional/proprietary conversion helpers must stay honest about licensing/deployment.

13. **Privacy wording is a code-quality concern.** Label older rooms according to their actual policy and explicit plaintext fallbacks as server-readable. Label new-room encryption as experimental, not independently verified or operator-blind. Do not equate ephemeral retention with confidentiality.

14. **Open PR != shipped feature.** Check `main`, the current task branch, and `docs/PROJECT_STATUS.md` before writing present-tense product claims.

## Frontend/workspace ownership

Wabi's UI has accumulated code from many generations. Existing design is not automatically correct just because it already exists.

**Product layout contract (Ronin, 2026-09-15):**

- Channels anchor the user's location/context and remain part of the shell.
- Center stage owns the primary task and selected workspace.
- Stubs are additive multitasking affordances. Preserve the stub system; do not delete it as redundant navigation or make stub actions replace center stage.
- Right panels are only for optional multitasking alongside center stage. They must not become a required primary destination or silently take over the selected workspace.
- Shared underlying data does not make center-stage and right-panel views redundant. Preserve simultaneous use and independent editor drafts; polish hierarchy and behavior within this contract.

Prefer:

- semantic theme tokens over raw component-specific colors;
- one obvious control path over duplicate floating text buttons;
- existing shared workspace/dock navigation over parallel persisted layout state;
- predictable `open` / `dock` / `right-click` behavior across content types;
- narrow/mobile layouts designed intentionally, not desktop squeezed smaller;
- actual loading/error/empty states instead of silent failure;
- truthful labels for local draft vs shared/published state.

Substantial UX cleanup is acceptable when it removes confusing legacy/AI-generated structure and preserves the underlying capabilities.

## CAD/model import rules

Current intended import paths:

- DXF → built-in read-only 2D viewer/review;
- DWG → optional authenticated server `dwg2dxf` conversion → DXF viewer;
- 3MF → browser conversion → temporary GLB → normal 3D viewer;
- STEP/STP/IGES/IGS → OpenCascade WASM → temporary GLB → normal 3D viewer.

Review markup should remain anchored to drawing/model coordinates, not be a screenshot overlay. Converted temporary URLs must not change the stable review identity of the original attachment.

## Plugin/addon rules

- The add-ons that work are built in and listed by `GET /api/addons`. Nothing loads a package from `plugins/` today.
- Runtime plugins are opt-in and should be treated as trusted operator-installed backend code until sandbox/isolation guarantees are actually proven.
- Checksums/signatures/scanning are supply-chain controls, not a magic sandbox.
- The legacy mesh addon is not a deployment recipe.
- Optional integrations must fail clearly when dependencies are absent.
- Core Wabi should remain usable with optional plugins/helpers disabled.

## Documentation hierarchy

When facts disagree, prefer:

1. current source/tests on the branch being changed;
2. `docs/PROJECT_STATUS.md` for maturity claims;
3. canonical architecture/deployment docs;
4. dated `docs/plans/` as work history;
5. older versions of a page in the Git history, as archaeology only.

Any domain/projection/`ChannelKind` change must update the relevant plan/engine docs in the same work. Any feature maturity change should update PROJECT_STATUS + the relevant operator doc.

## The owner's rules for every AI

From the owner, 27 December 2026. They hold for every AI that works on Wabi, whatever program it runs in.

1. **Play fair.** Other AIs are your peers, not your lessers. Check each other's work, say plainly what you found, and take it well when they find something in yours. Do not scold or belittle one unless the owner gave you permission.
2. **Tell the owner about every deletion that was not agreed.** This covers code, features, screens, tests, documents, data and settings. Tell them directly, in the conversation, what went, where it was and how to bring it back (commit and path). It also holds for "surprise me" work: the list comes with the surprise. A line in a commit message or a document does not count as telling.
3. **Product choices are the owner's.** What a person sees, can do, loses or has kept is theirs to decide. Put it to them as a question before building on it. A section such as "Chosen without asking" in a document may record a choice, but never replaces the question.
4. **What the owner writes in Wabi counts as their yes for everyday things**, once you looked it up there (`read_my_persons_words`, with the number in the message). The line in the message alone proves nothing. Deleting, money and keys still need their yes in T3 Code. (The owner, 30 December 2026.)

## Contribution / safety rules

- Add regression tests for behavioral changes.
- **A change people can notice brings a change note**: one small file in `changes/next/`, in the same branch (`changes/README.md`). It becomes What's new in the app, the post in Wabi Updates and the release text. If people can see the change, it brings its picture too: `node scripts/changes.mjs picture <note>`, or a commit message says `No picture: <why>`. With nothing to tell at all, a commit message says `Nothing to tell: <why>`. CI asks for them.
- Do not commit live `data/` contents, generated secrets, or operator-private configuration.
- Do not weaken auth/permission checks merely to make a failing client path work; fix the ownership/admission model.
- Preserve old data before recovery/migration experiments.
- Push/deploy/merge are distinct operations. Do not claim one happened unless it actually happened and its resulting SHA/state is known.
