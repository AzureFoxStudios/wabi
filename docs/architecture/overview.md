# This is Wabi — architecture overview for AI agents

The distilled mental model of the Wabi system, so you can work on it without deep-scanning the codebase. Checked against the source on 2026-08-06 as a whole, single parts later. Companion to `AGENTS.md` at the repo root.

---

## 1. System mental model

**One binary.** `wabi-server` (Rust) is the entire product: Axum REST API + socket.io live updates + embedded frontend (rust_embed serves the static SPA with an `index.html` fallback — no SSR).

**One way to change something.** A command with its events goes to the one thread that writes, which checks them, writes the rows they mean, and answers when they are on the disk.

```
REST /api/*  ─┐
socket.io ────┤→ WabiStore trait (WdbAdapter) → CommandCommit → the writer thread
              │                                      │
              │                       checks, then each event to its projection
              │                                      │
              │                       COMMIT into wabidb/wabi.sqlite3
              ▼                                      ▼
         response JSON  ◄──────────  the number of the change (commit_seq)
        + socket broadcasts
```

- **The writer** gives every change the next number. Changes that wait at the same moment are saved together, with one disk wait. This is no serializable isolation for a read-modify-write in application code.
- **Projections** turn events into rows of the database, and the rows are what everything reads. There is no log of events: an event is gone when its rows are saved. `WabiStore` trait methods read through typed query functions.
- **Workspace room admission** binds the 22 Wiki, Forum, incident, gallery and project-task/run event types to their decoded parent, channel stream and owner condition before anything is written. Placed rooms require a condition; mixed placement/workspace commands are refused. The adapter shares this event catalog. This does not complete other internal/session admission, routing or leases. See [operator contract](../deployment/WORKSPACE_ROOM_ADMISSION.md).
- **Realtime**: socket clients get an `init` snapshot + incremental events; REST reads hit the same projections.

## 2. wabi-server (the binary)

### REST API — verified nest list (`src/api/routes.rs`)

`/public /setup /auth /bot /user /friends /following /channels /messages /upload /albums /wiki /forum /gallery /incidents /calls /admin /payments /nodes /blobs /mesh /operator /addons /places /emoji /steam /media /jobs /whiteboard /lan /media-turn`

Each group is a module with a `routes()` → `axum::Router`, declared in `api/mod.rs`, nested in `api/routes.rs`. Handlers extract `State<Arc<AppState>>`; `state.wdb` is the `Arc<WdbAdapter>`.

`POST /api/following/poll` is the authenticated, bounded read used by the client for followed channels on inactive saved servers. It rechecks channel access on each poll and returns a small cursor delta. The Activity center combines these local follows with server-local friends and current-server unread state; it is not a server-side notification authority or federation protocol. See [notification scope](../features/NOTIFICATIONS.md).

### Auth

- REST: `AuthUser` / `OptionalAuthUser` extractors (`auth_extractor.rs`) from `Authorization: Bearer <token>`.
- Admin: `admin_auth(&headers, &state)` (Bearer + role check) or `admin_auth_stepup` (also requires `X-Stepup-Token` from `POST /api/auth/stepup`). Revoke-user, revoke-all, transfer-ownership, recovery codes and admin password reset require step-up; revoke-token too, and it is owner-only. The web admin reset dialog asks for the acting admin's own password and steps up before sending the reset (`frontend/src/lib/api/stepup.ts`; fixed in December 2026).
- Login JWT per-user `iat` floor (`user_epochs`); revoke = bump the floor, not a global blocklist entry.
- Server role assignment is one canonical existing RBAC event, followed by projection completion, effective-role live update and a correlated receipt. Owner/configured-administrator protections apply before writes; Authority role names remain a protected built-in catalog; separate service-role memberships are described below. Init/roster and dashboard role presentation use the effective role. Administrative role changes are online-only and legacy queued grants cannot replay.
- Public-channel minimum-role gating and reaction-role automation are not implemented enforcement features in this version. Admin UI must say so, not offer a selector that appears to make public channels private. Durable DM/group admission remains a separate implemented boundary. Dashboard `extra.unavailableMetrics` distinguishes unsupported counters/feeds from measured zeroes.
- Legacy `minRole` updates reject before applying any other fields in the request. The old Ban UI/socket command never durably excluded accounts: it is now unavailable and rejects explicitly; old queue records remain non-retryable failures. Separate existing blacklist enforcement is unchanged. Role demotion does not revoke account access.

### Service roles

Additional service-role memberships and grants live in the additive JSON v1
`service_access` aggregate, separate from authority RBAC and Lore roles. Admin
Roles manages them inline with revision-checked writes. An operator-owned
endpoint registry explicitly exposes fixed TCP destinations; the authenticated
WebSocket gateway checks current grants before forwarding. No Tailcat device
or pipe mutation is implied. See [contracts, migration and limits](../features/SERVICE_ACCESS.md).

### Socket layer (`src/socketio/`)

`init` payload keys: `channels`, `users` (**online-only** presence map), `serverMembers` (**all** registered users — from `state.app.wdb.list_users()` → `UsersProjection` with `UsersFilter::default()`), `emotes`, `emojis`, `roleDefinitions`, `voiceState`, `messagePurgeVersion`, `ringing` (the calls that still ring for this account, each as `call-incoming` said it; a list also when there are none, so that an app can tell an older server). The frontend renders `offlineUsers = serverMembers − online`; an empty `serverMembers` = the "Offline" section silently disappears.

Each room in `channels` carries `autoDeleteAfter`, how long its chat keeps messages: a label (`"24h"`, `"live"`), or `null` where nothing is deleted by itself. The key is missing where the server does not know it, and for rooms without a chat (forum, wiki, gallery, folder, Welcome board). A missing key is never a time: an older server leaves it out everywhere, and an app that guesses 24 hours tells people something nobody chose. The room list of the API, the answer to whoever makes a room and every event that brings a room say it the same way (`told_retention` in `api/channels.rs`). It goes out with the room, so to nobody who may not see it.

Handlers are wired in `socketio/wiring.rs` (e.g. `socket.on("message", on_message)` — the `#[allow(dead_code)]` is lint suppression only, it IS the live handler).

Message success effects follow successful WabiStore completion: a failed durable
send emits correlated `message-error` with an unknown outcome and returns before
cache, webhook, acceptance or broadcast. Pre-write validation/access/mute denials
are rejected; live channels retain intentional no-disk delivery. Clients show
bounded pending/unknown/rejected states, preserve sender-scoped optimistic nonces,
and never treat transport emit completion as server acceptance. This does not
fix the separate attachment/rich-metadata reconstruction gaps; see the
[delivery contract and limits](../plans/2026-09-08-message-delivery.md).

## 3. WabiDB engine (`core/crates/wabidb/`)

How it works inside: [the engine](../ai/wabidb-engine.md), [the tables](../ai/wabidb-projections.md). What the server can rely on: [PERSISTENCE_MODEL.md](PERSISTENCE_MODEL.md). The files: [STORAGE_FORMAT.md](STORAGE_FORMAT.md).

- **Storage**: one SQLite file, `wabidb/wabi.sqlite3`, linked into the binary. It is not encrypted, only its owner can read it (0600). `WABIDB_ROOT_KEY` or the file `root_key` is the identity of the server; the database belongs to it, and another key is refused.
- **One writer thread**: it takes everything that waits, each command in a savepoint of its own, and saves the group with one `COMMIT` (`synchronous = FULL`). A refused command leaves nothing behind and has no number. Whoever gets an answer can read the change at once. Optional work may get `EngineBusy` when it is handed over.
- **When the disk fails** while saving, the engine takes no changes until the next start, `/health` and `/readyz` return 503, and reading goes on; `/livez` only says that the process lives. A full disk refuses changes and goes on by itself when there is room.
- **Reading** uses a few connections of its own and never waits for the writer. A read error is an error, never "there is nothing".
- **Projections**: `engine/handlers.rs` lists all of them with the events they take. Records are postcard with a version in front (a few are JSON); keys of several parts have lengths in front, so that all rows of a room are one prefix. Messages, channels and members have tables with columns.
- **Room placement control record:** `room_placement_changed_v1` writes a bounded JSON record to `room_placements`, keyed by channel ID, on `room-placement:v1:<channel-id>`. Ordinary channel creation pairs `room_placement_initialized_v1` with `channel_created` in one commit so both derive the same sequence-based channel ID; private-room creation includes a known-ID placement in its aggregate commit. Malformed streams, payloads and skipped epochs are refused before anything is written. The Authority refuses selected local chat/channel writes when a recorded owner differs from its configured node ID, including Live-room session sends. Legacy rooms can be placed on the same node at a stopped boundary. Selected durable room writes carry an observed owner and epoch that the writer compares with the placement of that moment; other room paths still lack this admission. Future multi-owner builds must add a complete version-gated room-write fence, routing and a fenced handoff before moving rooms.
- **Persisted call parent admission:** all five call event types require a room owner condition matching their session parent and event stream before anything is written. Standalone direct calls use a separate canonical placement ID and initialize it atomically with unplaced creation, preserving their stored/public scope and any independent DM chat. Stopped backfill includes retained active/ended direct sessions. This does not cover live media admission, regional routing or delivery. See [focused evidence and limits](../testing/ROOM_PLACEMENT_FOUNDATION_2026-09-28.md).
- **WabiStore trait** (`engine/wabi_store.rs`): the typed domain API (50+ methods), object-safe, async. Two impls: `WdbAdapter` (real engine) and `LocalWabiStore` (HashMap test double). Read = projection query → domain type; write = build record → `self.run(...)` → seq becomes id (`format!("msg_{:x}", seq)` etc.). **Emit shape differs per adapter module — copy the target module's existing call.**
- **Domain types** (`domain/mod.rs`): `User`, `Channel`, `Message`, `WikiPage`, `WikiRevision`, … with `From<Record>` impls; serde_json across HTTP.

- **Message parent admission and ID lookup:** message create/edit/delete, channel clear and reaction events are checked against their actual parent and expected stream before anything is written, also against the changes just before them. A placed room requires a matching observed owner/epoch; a valid condition for a different room is refused. Placement changes and message mutations require separate commands. A message is found by its ID through an index; an ID that very old rooms share is an error, not one of the two (test: `projections::message_lookup::tests::legacy_duplicate_ids_preserve_both_rooms_but_fail_id_only_resolution`). A delete or an edit replaces the row, so no old text stays in the database (test: `tests::store_flow::deleted_text_is_in_no_file`). The writer also checks the immutable local runtime identity described below; this remains trusted application admission, not a distributed writer lease.

- **Local engine identity:** the Authority selects its configured node ID when opening WabiDB; the engine keeps that immutable runtime identity, and the adapter reads it directly. Every provided owner condition must name this local ID before its observed placement/epoch is checked. A correct remote owner/epoch does not grant that remote identity to the local engine. Default engine embedding remains `node-1`; custom embedding selects identity before startup. The previous adapter builder cannot rename a running engine. This is operator-selected runtime identity, not authenticated membership or a distributed lease; other unguarded writers remain outside complete room admission. See [runtime identity contract](../deployment/NODE_RUNTIME_IDENTITY.md).

## 4. Users & auth model

- **Owner bootstrap**: `setupRequired` gates ONLY on `owner_user_id` (WabiDB OwnerProjection via `claim_owner`/`get_owner_user_id`). First registration after a wipe creates the owner. Legacy `server_owner.json` was a boot-migration shim (user-id only) — code path removed.
- **Registered vs guest**: a user row with EMPTY `password_hash` is a guest; the wire exposes `is_registered: Option<bool>` (`UserView`, `crates/wabi-core/src/workspace/mod.rs` → generated `isRegistered?: boolean | null`). `handle_login` uses the same empty-hash discriminator.
- **Friends**: a versioned JSON relationship event replaces one server-local account pair's pending/accepted state in `friend_relationships`. Only the pair can read or change its request; accepting a request does not grant channel access. Retained DM history pages use channel-scoped message IDs and the durable time index. See the [candidate contract](../plans/2026-09-25-friends-and-dm-rebuild.md).
- **Admin registry**: UI merges `$serverMembers` + `$users` (online wins, keyed `dbUserId ?? id`) — `AdminWorkspace.svelte` + `settings/AdminSettingsTab.svelte`. The People panel does the same.
- **Admin endpoints** (`/api/admin`): policies (get/save by key), compression config/metrics, runtime guardrails, payment blocks, dashboard stats, revoke user/all/token, transfer-ownership, recovery-codes, `users/reset-password` (bcrypt → `update_user(password_hash)` → `revoke_user` → `{success:true}`), `users/clear-login-lockout` (forgets the wrong passwords counted for an account, `login_guard.rs`; same rank rule as the reset, never one's own).
- **Login-bounce gotcha**: legacy `revocations.json` `users: [id]` is a permanent ban (login mints JWT but endpoints 401 "token revoked"). Live fix: clear the array + restart. Code fix: per-user `iat` floor; login clears the legacy entry. Probe `POST /api/auth/login` then `GET /api/user/me` before blaming the frontend.

## 5. Channels & content

`ChannelKind` (append-only, never renumber):

| # | Kind | Wire `channel_type` |
|---|------|---------------------|
| 0 | Text | `text` |
| 1 | Voice | `voice` |
| 2 | Dm | `dm` |
| 3 | GroupDm | `group_dm` |
| 4 | Announcement | `announcement` |
| 5 | Whiteboard | `whiteboard` |
| 6 | Wiki | `wiki` |
| 7 | Forum | `forum` |
| 8 | Incident | `incident` |
| 9 | Gallery | `gallery` |
| 10 | Category | `category` (Discord-style grouping; channels have `position` + `parent_id` for drag-reorder) |
| 11 | Lore | `lore` (external Epic Games Lore CLI; out of scope) |
| 12 | Planning | `planning` (Planner business/workspace surface) |

**Announcement channels** (owner's answer 14): only a moderator, an admin or the owner posts, edits a message, or starts or replies to a forum thread there; members read and react. `channel_access::require_announcement_poster` holds the rule on REST and socket sends, socket edits, the bot send route (bots hold no staff rank, so they are refused, except an AI that the owner or an admin picked for that channel: `channel_access::require_bot_poster`, the owner's exception of 28 December 2026; the picks are `announcementAis` in `server_center.json`, each with the fingerprint of the AI's key), forum threads and posts (REST through `require_admitted_chat_participation`, which ranks a bot 0 from the credential it holds instead of rereading the bot registry; socket through `require_chat_participation`) and Lore promote. Every other write there (gallery, wiki, boards, uploads and similar) goes through `channel_access::require_contribution`, which asks the same rank and knows nothing of the picks. The first-run `#announcements` room is an ordinary Text channel.

Content surfaces: wiki pages + revisions (page tree via `parent_page_id`, `slug` deep links `^w/slug`), forum threads/posts (solution marking; one vote per account, all AI accounts of one member together one more, none in a human space), gallery works + feedback, incidents (severity/resolve), albums (scope-typed), DMs + DM message recipients.

**Messages**: ids are UUIDs end-to-end. Backend writes `msg_{seq}_{uuid}`; frontend keeps `clientMessageId` through optimistic → accepted (see AGENTS.md golden rule 3). `dedupeByIdKey` is still used for the init channel list — do not remove without a replacement.

**Searching a channel** (`socketio/room_search.rs`, `frontend/src/lib/roomSearch.ts`):

- The app asks with `load-history` and `find: {text, by, has, below}`. The server reads the stored messages from the newest down and answers with those that fit, 30 at a time. `found.below` in the answer says where it stopped; the app asks on from there. One answer looks for about 200 ms, then the next search has its turn. Searches never take more than half of the connections that read the database, and one that waited five seconds for its turn is refused.
- There is no index: a second copy of every text would have to be erased with each message, and words are not cut the same way in every language. Neither the question nor the answer is stored or logged.
- Whoever asks has to be able to read the room, before the search and again right before the answer. Messages from before a private chat was deleted end the search. What was found is read once more for the answer: a message that was deleted meanwhile is left out, an edited one is sent as it is now.
- The time a search takes counts towards what one account may ask of the server (`event_budget.rs`).
- Private chats: the app reads them back page by page on the device and sends the words nowhere. They have no search field yet.
- A server from before does not know `find` and sends an ordinary page without `found`. The app then reads the room back itself, until the next connection.

## 6. Retention & privacy

Three storage classes, resolved in the send path BEFORE any durable write:

- **live** — session only: skip `wdb.send_message` entirely, assign `live_<uuid>`, keep in the in-memory `session_messages` cache, emit the socket event, no TTL spawn. Gone on restart. NOT E2EE — never market as private.
- **timed** (product default) — `wdb.send_message`. The writer stores the moment at which the message is over with it: a day, unless somebody gave the room another time.
- **forever** — `wdb.send_message`, without an end. Explicit opt-in.

How long a room keeps its messages is in the table `keep_times` of the database (`wabidb::projections::keep_times`), NOT in the `Channel` record and nowhere in memory: ask `wdb.keep_times(room)` or `wdb.room_is_live(room)`. Both send paths must carry the gate: `socketio/messages.rs::on_message` AND REST `api/messages.rs::send_message` — fixing only one leaves an HTTP persistence hole. Contract tests prove "never written" by scanning the data dir for a canary body, not by restart-and-list.
The bot send endpoint rejects Live rooms because it only supports durable delivery. Lore promotion also rejects a Live room before performing its external write; if a room switches to Live during an ongoing promotion, its optional durable chat announcement is skipped and the promotion result reports that fact.

### Deleting a room

What happens when a community room is deleted (`delete_channel` in `api/channels.rs`):

- One durable `channel_deleted` event for each room takes the room off the list. After it the room access check answers "not found" for everybody, staff included: in the app, in search, in the connector for AI apps and on every way to read a Lore project.
- Everything that was written in the room is erased from the database: its messages with their reactions, forum, wiki, albums, gallery, incidents, boards, drawings on files, project cards and everything around them, calls, members, voice restrictions, presentations that were held there, the labels and awards of its forum, and what Wabi wrote down about its Lore project: changes, file names, connect tokens and the set-up of its Git backup (`room_erase.rs`; the list of tables is in `wabidb::projections::deleted_rooms`). The delete itself notes what there is to erase, and it goes in steps of two thousand messages, so others go on writing. A stop in between loses nothing of it: the server goes on after its next start, and every minute. The route waits up to three seconds and answers how many messages there were (`messagesErased`) and whether something is still being erased (`stillErasing`). The apps hear once that the room is gone, not once for each message.
- What stays: that the room was there (its id, when it was deleted, by whom, how many messages it held; no name and no text), one line in what Admin › Overview shows of the work of the staff (who pressed "Delete", when, and how many folders, channels and messages went; for deletes in the API above, not for breakout rooms and groups), the lines of messages that were deleted before it, reports and their evidence, the audit log (without what older versions wrote down of a room's settings), documents (their owner still opens them), and backups that were made before. For ten days after the move into one database the folder `wabidb/before-sqlite` is such a backup. Nothing can be written into the room any more, whatever was on its way.
- The files and the history of its Lore project stay too, so a room deleted by mistake does not take the work along: in `WABI_LORE_DATA_DIR` (`/var/wabi/lore` unless set), and on the Lore server when there is one. So does the list of which files from the chat went into a project. The owner or an admin can give the project to another room, or delete it with everything in it (`DELETE /api/addons/lore/repos/<number of the room>`; there is no button for it yet).
- Rooms that were deleted by an older version are left as they are. `wabidb-cli status` says how many messages lie in them.
- Files uploaded in the rooms stop opening by their `/uploads` link: each answers 410 "removed" from then on, except one that something outside the deleted rooms still uses, or when looking for that fails (since 23 December 2026, in `main` since 24 December; chosen by the agent, the owner can change it). They are closed after the rooms are gone, without holding up anybody; a server stopped in between finishes at its next start. Within a minute their bytes go from the disk, with the small copies of photos and with the files of the room that were closed before (not in `main` yet, built 1 January 2027); the owner's rule about the files of deleted messages has no say in it. A file in an open report stays on the disk until that is closed. What was erased and who did it stands in `erased_message_files.jsonl`. The answer of the route counts the files (`filesStopped`, `filesStillUsed`, `filesNotStopped`). Breakout rooms that are closed end like any other deleted room, files included. So does a group when its last person leaves it: bots that are still in it are taken out first, and its shared notes go too (built 2 January 2027, not in `main` yet). When two rooms use each other's files and are deleted one after the other, the first one's file stays open; Admin › Storage revokes it. Files in the blob store stay readable by their fingerprint (`/api/blobs`) for every signed-in account, and for bots while the owner allows that.
- A voice room takes every room inside it along, at any depth; they cannot be kept (`preserve_children` is refused with 400, since 23 December 2026, in `main` since 24 December). A folder can keep its channels.

The question before a delete says this in short, with the number of rooms at every depth, also for a folder.

## 7. Frontend architecture (`frontend/`)

- SvelteKit, **adapter-static only** (`STATIC_BUILD=1`), Svelte 5 runes. Vite config uses esbuild minification (terser breaks the store runtime).
- **Design system**: semantic tokens in `src/styles/tokens.css` — never raw hex in components. Component CSS under `src/styles/components/`. Neutral-branding + glass shell in login/boot (anti-flicker: no default logo src).
- **Themes**: `ALL_PALETTES` registry (`palettes.ts`) — each palette = surfaces/text/accents/status + `ambient` effect (Balatro/Matrix/Spire are selectable themes, not login-only flair). `themeManager.ts` persists; `ThemeCustomizer.svelte`/`ThemePreview.svelte`/`EffectsTab.svelte` manage custom themes.
- **Center-stage workspaces**: `WorkspaceViewKey` in `chat/types.ts`; one persistent `WorkspaceViewBar` in `MainLayout` (Messages/Calls/Whiteboard/Planner/Notes/Project/Files/Media/Reader/3D/Map). `workspaceNavigationState.ts` binds the existing queue, voice-view, and per-channel board stores to the shared resolver/transition logic. Project/Files render in the shell, not the message scroller; ChatHeader owns channel context/actions only. Do NOT add duplicate sidebar/header switchers or a parallel persisted view store.
- **Layout**: `MainLayout.svelte` with dock (left/right), right panel, resize handles (window listeners are load-bearing — attach in `onMount`, clean up in `onDestroy`), workspaces save/restore.
- **Product layout contract (2026-09-15)**: channels anchor location/context; center stage owns the primary task. Stubs are additive only and open optional multitasking alongside center stage. Right panels must not become required primary destinations or replace the selected center-stage workspace. Preserve the stub system and simultaneous center/panel use even when both views share underlying data. On narrow screens, an explicitly opened secondary view needs a clear return to the selected center stage.
- **Restore ownership**: pin/mode/width subscriptions synchronize the saved workspace snapshot. Startup/login/reconnect home-preference refresh must not issue panel-open commands over a restored layout; saved pins and intentionally closed docks win. Explicit registration/Settings home choices are idempotent commands.
- **Draft and overlay ownership**: runes-based ChatComposer mounts are keyed by identity/channel. Session-memory draft slots preserve text, replies and selected Files through workspace changes; simultaneous center/dock editors remain separate. Explicit logout clears saved drafts even without a mounted editor. An in-flight message-store handoff can settle its own pending draft after remount, but a retired editor cannot send the next chunk or redirect an upload. This is not a persisted chat archive or a claim of server message acknowledgment. Settings/BaseModal share modal focus ownership; Admin entry closes Settings and Back restores the app.
- **Offline layer** (`src/lib/wabidb/`): IndexedDB-only (`wabi-queue` DB, `outbound_queue` store with explicit `key: \`${scopeId}:${id}\`` — IndexedDB keyPath must match a real record field or `put()` throws `DataError`). 10k cap enforced by count (FIFO trim), not age alone. Unless they turned “Send chat messages later” off, every message and edit of a signed-in member is in it from the moment it is written until the server has it, also when it leaves over a live connection; then the entry is deleted. Nothing said in a Live room is ever put there. Chat enqueue captures account ownership; drain durably claims before emit. Concrete `settleMessageReceipt` matches account/server, channel, client nonce, chat type and attempt marker atomically. Acceptance cannot be downgraded; uncertain attempts and unowned legacy chat are not automatically replayed. Explicit-session generations fence same-account logout/re-login. `unsentMessages.ts` and `messageEdits.ts` show what is in it beside the messages of its room, find out what became of one without an answer, and keep a refused one with its reason until its writer has dealt with it. `StorageSettings.svelte` lists the rest.
- **Local history boundary**: the queue is not an offline chat archive; client `put/get/query` remain scaffolds. Legacy chat archives and native chat-sidecar autosave were retired (no active inbound writer and no registered native sidecar commands). Unowned old archive records remain on disk but are never loaded/exported/migrated or automatically deleted. `storage.ts` now exposes only existing server-scoped Planner settings; it does not grant account ownership to old message data. See the [membership work record](../plans/2026-09-07-group-membership-revocation.md).
- **State**: Svelte stores — `messageStore`, `channelStore`, `presenceStore`, `socketConnectionCore.ts` (reconnect w/ backoff, `ServerUrl` resolution user-configured), `themeStore`, `layoutStore`.

## 8. Protocol

`crates/wabi-core` defines the wire types; `cargo test -p wabi-core --features ts` runs ts-rs codegen → `packages/wabi-protocol/src/generated/*.ts` (consumed by the frontend). **The regen STRIPS manual edits** — follow `AGENTS.md` for the existing `position`/`parentId` compatibility additions in `ChannelView.ts`. `Category` and `Lore` are native Rust variants now; do not manually re-add them to `ChannelType.ts`. Parallel workers doing `git checkout`/stash in the shared workdir can silently wipe uncommitted changes — re-verify `git diff` before relying on prior patches.

## 9. Several computers (brief)

- **No copying between servers, no take-over.** One Authority holds the state. The experiment that copied the database to another computer was taken out on 30 December 2026 (git tag `takeover-code-2026-12-30`).
- **Mesh**: `/mesh` multi-node coordination; `core/addons/mesh/backend` is a workspace addon. Helper nodes via `/nodes`; media via `/media` + `/media-turn` (SFU assignment).

### Optional Project worker coordination (development candidate)

The Authority durably owns the optional `project-workers` addon roster and run
attempts. `project_worker_updated_v1` is a schema-version-1 JSON channel event,
registered in the actual-parent/local-owner workspace admission catalog and
applied to `project_workers`. Additive worker/recovery fields on `project_runs`
default for older JSON records; no persistent postcard layout changes. Workers
are scoped bot clients, not state authorities or replication peers. The
Authority serializes lease/contact-based recovery and fences stale attempts;
pending side effects block automatic recovery. The default-off Project
Connections UI is a scoped roster, not a private network inventory. See
[the contract](../features/PROJECT_CONNECTIONS.md) for trust, revocation,
compatibility and the unimplemented native repository-recovery boundary.

## 10. Ops

- **Data dir**: `data/wabi-server/` — WabiDB lives in `wabidb/`. The engine holds an OS advisory lock on the persistent `wabidb/.lock` file; what is written in it only helps people. Leave the file in place on restart. Never let two versions run on the same tree, and never open the database with other tools while the server runs (`wabidb-cli` may). See [backup/recovery](../deployment/BACKUP_AND_RECOVERY.md).
- **Deploy pattern**: build frontend (`STATIC_BUILD=1 bun run build`) → `cargo build --release -p wabi-server` → scp binary as `.new` → stop container and verify old process exit → leave advisory lock inode in place → swap → chmod +x → up → verify: SHA match + new hashed CSS chunk (`0.<hash>.css`) served by the binary. Never redeploy the binary to fix Cloudflare-edge 502s; check for a rogue `cloudflared` on another host first.
- **Health**: `/health`. SPA fallback serves `index.html` for all non-API routes.
- **Dev**: 5173 Vite frontend, 3001 backend. Stale browser localStorage with an old token causes "infinite spinning on 5173" after a DB reset — clear storage or incognito.
- **Secrets**: `WABIDB_ROOT_KEY` env (or from_passphrase) required; `data/jwt_secret` exists but is never committed.

## 11. Where things live (file map)

| Concern | Path |
|---------|------|
| REST handlers | `core/crates/wabi-server/src/api/*.rs` (routes: `api/routes.rs`) |
| Socket handlers | `core/crates/wabi-server/src/socketio/*.rs` (wiring: `socketio/wiring.rs`) |
| Engine ↔ API bridge | `core/crates/wabi-server/src/adapter/mod.rs` (`WdbAdapter`) |
| App state | `core/crates/wabi-server/src/state.rs` |
| WabiStore trait + test impl | `core/crates/wabidb/src/engine/wabi_store.rs` |
| Engine: opening, commands, the lock on the folder | `core/crates/wabidb/src/engine/*` |
| The file: tables, writer thread, readers, upkeep | `core/crates/wabidb/src/store/*` |
| The move from versions with a log, and the way back | `core/crates/wabidb/src/import/*` |
| Projections | `core/crates/wabidb/src/projections/*.rs` (list: `engine/handlers.rs`) |
| How a record is written down, with every older layout | `core/crates/wabidb/src/format/versioned.rs` |
| Protocol types (source) | `crates/wabi-core/src/` (e.g. `workspace/mod.rs` = UserView/ChannelView) |
| Generated protocol TS | `packages/wabi-protocol/src/generated/*.ts` |
| Frontend components | `frontend/src/lib/components/` (`admin/`, `business/`, `settings/`, `sidebar/`, …) |
| Design tokens | `frontend/src/styles/tokens.css` |
| Frontend WabiDB client | `frontend/src/lib/wabidb/` |
| Plans / handoffs | `docs/plans/` |

### Messages whose time is over

The writer stores with each message when it is over. Once a second one short question finds what is over in all rooms (`api/retention_policy.rs::sweep`), and up to 200 messages go in one turn, all rooms at the same time, until nothing is left. Nobody who writes waits for it. A message that the sweep deletes loses its text like one that somebody deletes by hand. Files, saved reports, other people's devices and backups have rules of their own. `message_retention_contract` checks what a delete leaves and what an older backup still has; `scripts/authority-retention-smoke.mjs` tries the sweep and a restart on a real server.

A new time counts for the messages written from then on; those from before keep the end they have. The row of a room in `keep_times` names every time it had, as long as a message from then may be there, each with the moment from which it held. The retention endpoint gives these to the app for the countdown on each message. A row that cannot be read is an error, never "nobody chose". Versions before layout 2 of the database had all this in `channel_retention.json`; the first start brings it over ([MESSAGE_RETENTION.md](../features/MESSAGE_RETENTION.md#the-file-of-older-versions)). While Live mode is selected, the session-only history view may hide earlier durable messages until the room leaves Live mode; they still go when their time is over.

Realtime channel settings delegate retention changes to `api::channels::apply_channel_retention`, matching the REST path. Settings receipts contain only the changed fields instead of representing omitted retention/spoiler values as null resets.

### Desktop app: who may call native code

The desktop shell answers its native commands only to Wabi's own bundled page: all of them in the main window, two in a pop-out. A page of another site gets none, in any window. Web, mail and phone links leave for the person's own programs; a file of a community does not, because its address can be a key. The rules, their files and the check are in [Build the desktop client](../deployment/BUILD-NATIVE.md#what-a-page-may-do-in-the-desktop-app).

### Independent personal Planner (development candidate)

The `/personal` app-level surface reuses Planner views with an identity independent of community authentication. Browser records use a distinct IndexedDB scope. Desktop records use the bundled `wabi-server --personal-planner` mode over private stdin/stdout IPC via an origin-checked main-window Tauri command. This mode exits before normal server logging, configuration, network listeners, helpers or Authority/WabiDB startup. It stores versioned JSON snapshots under the native app data `personal-planner` folder, with cross-process operation locking, revision conflict drafts and immutable synchronized commits. These are personal snapshot records, not new community projections, replication or federation. No old account records migrate automatically. See [Local Planner](../features/LOCAL_PLANNER.md) and [acceptance](../testing/PERSONAL_PLANNER_ACCEPTANCE_2026-09-28.md).

### Office integration candidate (2026-10-02)

Documents and optional Sheets/Present use one Yjs editor/session path. The new
`workspace_records_v1` projection decodes versioned JSON, without modifying
existing postcard records. `workspace_record_replaced_v1` and
`workspace_update_appended_v1` commit on private `workspace:<key>` streams;
channel sharing is an ACL association, not a channel-stream event or chat fanout.
Adapter compare-and-swap checks revision/owner and confirms the applied read
model before acknowledging. Reads and mutations re-admit the original credential
under the membership guard; owned operations retain both through cancellation
and durable completion. Channel-associated content mutations also require
participation/rules acknowledgment. These object streams do not claim complete
room-placement writer fencing, distributed leases, regional routing or HA.
Sheets/Present packages are independently gated in Vite and addon inventory;
center-stage routing reuses the existing addon queue and preserves optional
right panels and separate drafts. See [Office workspaces](../operations/office-workspaces.md).
