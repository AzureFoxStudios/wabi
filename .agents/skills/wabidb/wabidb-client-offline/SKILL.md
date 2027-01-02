---
name: wabidb-client-offline
description: "Use when changing frontend/src/lib/wabidb outbound queueing, reconnect drain, message receipts, group-intent fencing or Offline & Storage settings."
metadata:
  version: 1.3.0
  author: Hermes
  platforms: [linux, macos, windows, web]
  hermes:
    tags: [WabiDB, Frontend, Offline, IndexedDB, SvelteKit, Queue]
---

# WabiDB Client Offline Layer

This is the shared browser/Tauri **client queue**, not the Rust event-sourced
engine. Source-verified 2027-01-01. The IndexedDB outbound queue is real, but
`WabiDBImpl.put/get/delete/query` are still scaffolds. Do not claim complete
offline projections or that every emit is safely queued. The SQLite backend
file exists, throws unsupported errors and is not selected by default.

## Ownership and files

- `types.ts`: client interface, scopes and JSON/structured-cloned QueuedAction.
- `index.ts`: `openWabiDB/getWabiDB` singleton and delegation.
- `queue/manager.ts`: scoped enqueue, notes about what leaves online, durable
  message claims, receipts, `onChange` for this tab and the others.
- `queue/db.ts`: IndexedDB `wabi-queue/outbound_queue`, keyPath `key`.
- `queue/groupPolicy.ts`: online-only membership and stale group intent policy.
- `drain.ts`: serialized draining of what waited, with connection/authority
  rechecks. Do not reintroduce parallel drains or emit-then-success for messages.
  Edits do not go out here.
- `../unsentMessages.ts`: puts each unsent message into its room, finds out what
  became of one without an answer, sends again, takes back. `../messageEdits.ts`
  does the same for edits.
- `../openWords.ts`: open words for a private conversation that waited here leave only
  after the server has said, over this connection, that it is still readable.
- `../unsentActions.ts`, `../unsentNotice.ts`, `../components/UnsentMessagesList.svelte`:
  the buttons beside such a row, the toast with the way to its room, the list in
  Settings › Storage.
- `scopes/registry.ts`: localStorage scope descriptors/preferences.
- `StorageSettings.svelte`: queue counts, retry and scope UI.
- `../storage.ts` / `../storageDb.ts`: settings-only access for existing
  server-scoped Planner preferences. No current incoming-message archive pipeline.

## Group intent is versioned, not blindly replayable

Group create/add/kick/leave are **online-only commands** handled by
`groupOperations.ts` and `groupOperation.ts`. They wait for the correlated
application result, not an emit receipt. Old queued membership/avatar actions
are permanently failed for review; `retryFailed` must not re-enable them.

New queue entries capture `authority.realm` (normalized server + JWT subject)
before storage awaits. Group content also captures the exact string
`membershipRevision` from `groupMembership.ts`. This is a local stale-work
fence, NEVER server authorization. Another realm's entries defer. Group content
waits for authoritative init and requires the same revision; missing legacy
context, removal, or remove/re-add invalidates it. Do not stamp authority during
drain: that would silently adopt another account's old intent.

Group mutation helpers and all clients must ship with the versioned backend.
See `docs/plans/2026-09-07-group-membership-revocation.md` for the actual contract
and actual verification/release status.

## Legacy archives are quarantined, not migrated

The old ChatStorage implementations, delayed archive cache, archive export UI and
Tauri chat-sidecar bootstrap were retired after a headful regression exported a
removed group's unowned archive. Neither native entry point registered the
sidecar commands, and no current inbound caller populated those archives. Do not
restore a fake history/autosave toggle or build a parallel store to satisfy an
obsolete roadmap.

Old `wabi-chat-db` and server-scoped database `messages` stores stay untouched:
their account ownership cannot be proven, so the app must not load/export them,
adopt them for the current login, trim or delete them automatically. No purge of
unowned user data is claimed. `LocalSettings` opens only `settings`; the directory
barrel re-exports the same singleton. Existing Planner preferences remain
server-scoped, not newly account-private. Settings writes acknowledge transaction
completion; request success followed by abort is a failure.

New managed chat history would need an explicit ingestion contract, server/account
ownership, membership-incarnation fences on persisted reads/writes/exports, and
an authorized legacy recovery design. The supported outbound queue is not that
history. `StorageSettings.svelte` says so, displays real queue results/errors and
does not render the scaffold usage estimate as measured storage. Its translation
keys live under `storage.offline`, not the nonexistent root `offline` namespace.
Run `node scripts/storage-boundary-browser-smoke.mjs` for real IndexedDB + Settings
coverage in browser and simulated native modes; it does not prove native WebView.

Call recovery is **not** owned by this optional queue. SocketManager notifies
call owners after authoritative init; owners await device/voice admission and
rebuild relays on the new socket object. Do not restore the old post-drain
`rejoinWabidbCallRooms` hook or infer roster completion from emit ordering.
Voice join/subscribe/leave/unsubscribe and transmit-mode actions are also
ephemeral call intent: new enqueue rejects them; legacy rows fail permanently
with a voice-specific reason. Sidebar subscriptions go through the call owner,
and local unsubscribe still works between socket objects. A queued old leave
must not race a fresh readmission; recovery republishes current routing mode.

## Queue persistence and acknowledgements

Administrative assign-role/remove-role are online-only too. `serverRoleCommands`
awaits correlated server results and fences socket/realm changes. Enqueue rejects
these actions, and drain permanently fails old queued grants with a role-specific
explanation; general Retry must not revive them. Do not replay an administrator's
obsolete intent after reconnect.
Since December 2026 an Admin grant also carries a
`stepupToken` minted from the owner's password just before the emit
(`adminRoleStepupPrompt.ts`). The server accepts it for an Admin grant only within
120 seconds of minting, so it is never stored or queued.

`ban-user` is unsupported, not an offline-capable moderation command. Reject
new enqueue attempts and retain legacy records as permanently failed with
`retryable: false`; never emit or silently delete them. A role demotion is not
a ban, and a socket notification is not evidence of durable exclusion.

Composer drafts are separate session-memory UI state (`composerDraftState.ts`),
not an incoming archive or outbound queue. They retain text/replies/File objects
across workspace switches without disk writes; logout/account/server changes and
group removal retire them. Resumable upload hints use a v2 server/account-scoped
key; old unowned hints remain untouched and are not adopted. Upload work rechecks
its captured editor/realm/group before continuing after awaits.

Every entry says which server it is for (`server`, the one of its window, see
`serverUrl.ts`). The drain leaves everything for another server alone, also what a guest
left waiting, who has no `authority`. An older entry with neither fails with
`NO_SERVER_QUEUE_ERROR`: nobody can tell any more where it belonged.

Records contain `id/type/scopeId/status/createdAt/payload` plus optional
`server/retriedAt/error/retryable/authority/attemptedAt/sentTo/kept/unwritten/deliveryOutcome/reason/was`. These are client IndexedDB
records, not Rust postcard records. `reason` is a code; its words come from `limitRefusal.ts`
(`delivery.why_*`), so a reason kept here is read in the language of today. Preserve `key: scopeId + ':' + id` on every
write: passing a separate put argument does not satisfy an inline keyPath.

A browser may close the database at any time, for example while the app is in the
background. `QueueDB.run` opens it anew and does the whole transaction once more.

What is done with one entry happens one after the other (`inTurn` in `queue/manager.ts`):
its answer can be faster than the disk. When the disk takes nothing more, what leaves over
a live connection leaves all the same and is held in the memory of the page (`unwritten`,
"on its way"); once it is refused or has to wait, it is written down after all. What would
have to wait and cannot be written down is refused, and its writer is told.

Resolve writes on **transaction completion**, not request success.
`QueueDB.updateAction` does read-modify-write in a single transaction;
`claimMessage` uses it so concurrent tabs cannot both send one queued message.
For what waited, persist `attemptedAt` BEFORE emit, then recheck the socket and group
access; if the line went in between, `releaseMessage` lets it wait again. What leaves
over a live connection is noted right after the emit (`noteAttempt`), never before:
a slow disk must not hold a message up. A receipt waits for that note. No message leaves
the queue before `init`, because nobody knows the server until then.

A chat message leaves the queue only after a complete `message-accepted` (or when its
room comes from the server with it), via concrete
`getWabiDB().settleMessageReceipt(channelId, clientMessageId, realm, result)`. It
matches chat type, captured account/server realm, channel, nonce and a durable
attempt marker inside the same status transaction. Accepted means deleted: nothing of
a delivered message stays on the device. Never settle by a bare client ID or adopt
unowned legacy chat rows; retain those as non-retryable failures. New chat enqueue
requires an account realm.

Nothing said in a live room is ever written to disk, and nothing at all is kept while
"Send chat messages later" is off, or nothing says that it is on: `_howKept` in
`messageStore.ts` says which, before every write. Without a line such a message is refused
at once and stays in its field. One that left in a live room is noted in the memory of the
page (`unwritten`), until its answer. A room without a known lifetime (`keepsMessages`; an
older server never says one, and a missing `autoDeleteAfter` is not "forever", which is
`null`) may be a live one: what is on its way there is held in memory too. What waits for a
connection there is written down like anywhere else, or it would be gone with the page.

A room keeps the order in which things were written: while an earlier message stays here
for the moment, a later one waits behind it (`held` in the drain, `goesFirst` and `turns` in
`unsentMessages.ts`). Messages for other rooms do not wait for that. Two windows of one
account take turns: what comes after a message that another one has just sent stays behind
it for up to `OTHER_TAB_MS`.

### An attempt without an answer

`unsentMessages.ts` owns this. The row says that Wabi is checking.

**A server that knows repeats gets it again.** Since January 2027 the server derives a
message's id from writer, room, `clientMessageId` and text, so it knows one it already has
(`message_repeats.rs`) and says so in `init` (`knowsRepeats`, another value after each
start). An attempt goes again by itself only when `mayGoAgain` allows it: the server that
got it (`sentTo`) and this one both know repeats, and it is less than a day old. A room that
is live now, or without a known lifetime, gets it only from the same run of the server and
for ten minutes. `kept` remembers whether the room kept its messages when this one was sent:
without it, the message never goes again into a room that keeps them now. `_goesAgain` adds:
once over each line, not into a group whose membership changed, and no open words into a
conversation that is sealed by now. `claimRepeat` takes it first, so that two windows do not
both send it, and what another window sent within `PATIENT_RECEIPT_MS` is left to that one. Signing out takes `sentTo` off what stays
(`signedOut`), so nothing goes again by itself after that. Every other uncertain attempt
stays uncertain; an older server's copy has a random id.

**Otherwise its room is asked.** After a reconnect the room comes by itself; a line that
stands and gives no answer is asked for the room, once, also when nobody has it open. What
another tab sent is looked after here once its time for an answer is over (`lookAfterOthers`).
The message is found by its client ID, or, because a restarted server has forgotten those,
by the same words from the same account at that time. If it is not there after a short
wait, the row says that nobody knows, and sending again is its writer's decision. That is
a new message with a new client ID; the old entry goes once the new one is written down.

### Refused

A correlated refusal of a first try means the message is not on the server. (Of one that
went again it says nothing about the first: `_wentAgain`, treated like no answer.) The row stays, with the
reason and what its writer can do, until they deal with it; what was not sent stands at
the end of its room (`unsentLast`). The refusal is written down before anything else is tried. Whoever reads "the last message" of a room uses
`latestStored` or `latestNews` (`historyWindow.ts`). Two refusals the app puts right by
itself, once: `e2ee_required` (sealed for how things stand now) and `access_denied` in a
channel that was never entered. In a group only while the membership revision is the one it
was written under. Do not add uncertain attempts to that list.

### Edits

One entry per message, `edit:<realm>:<message id>`; a newer edit takes its place. `was`
holds what the server may have had. An edit goes out when its room is here again: if the
message was changed elsewhere meanwhile, it is kept back and stands beside the message. It
counts as saved only by `message-edited` or by the room itself. An edit may go out twice,
because that changes nothing. A message that is not among the latest of its room is looked
up alone first (`load-history` with `aroundMessageId`, limit 1). One that another window
has just sent is left to that window for `PATIENT_RECEIPT_MS`. While the message itself is
being deleted its edit is put aside, and it comes back if the server refuses the delete
(`whenDeleting` in `messageStore.ts`).

### Deletes

`delete:<realm>:<message id>` holds the two ids and nothing else. So it is written down in
every room, a live one too, and whatever "Send chat messages later" says: a message that
somebody took away must not come back with the next page. It stays until `message-deleted`
or `delete-error`, and is asked once over each connection (`_askToDelete`). A message that
the server does not find counts as deleted; one it could not look up does not
(`message_missing` in `socketio/shared.rs`). In a group it only needs its writer to be in it
still, whoever came or went since. One of a guest has no realm and goes the old way: gone
from here once it has left.

### Deadlines

`messageDelivery.ts` owns one deadline per socket/channel/client ID, shared by
online and queued sends. Disconnect/timeout/transport exceptions are unknown,
not proof of rejection. Correlated pre-write denials are rejected. Acceptance
wins over rejection, which wins over uncertainty, including a resumed drain or
another tab's late transaction. A late valid receipt may confirm a failed
attempt. An online send stands in the queue from the moment it left, with its
`attemptedAt`, and goes again under the rule above; the drain sorts by the time a
message was written or sent, whichever was first.
Signing out forgets what is on its way (`forget`). Receipt callbacks and
drains capture `authSessionGeneration` as well as realm/socket: logout/re-login
to the same account must not revive old work. If reconnect drained before an
enqueue committed, request a fresh serialized drain after successful enqueue;
do not overwrite an already sending/accepted row with the queued label.

The socket server now stops all success effects when the WabiStore write fails;
live channels intentionally skip disk. This does not establish full attachment
or rich-message reconstruction after restart. See the message-delivery plan for
the tested boundary and remaining metadata problem.
Non-message legacy dispatches still use their existing emit completion behavior;
do not generalize membership/message guarantees to all action types.

Preserve the 10k queue cap: prune by age first, then trim oldest records if still
full. What people wrote and what they took away is never thrown out for it
(`mayBeThrownAway`): a queue full of that refuses the new entry, and the sender is told.
Preserve non-retryable failures. Do not retry an attempted message merely
because the user pressed the general Retry button.

## Verification

- `bun test --isolate src/lib` for pure policy/receipt tests and existing frontend regressions.
  `test/lineFixture.ts` runs the real connection, sending and queue over a line that can
  be cut: see `unsentMessages.test.ts`, `messageEdits.test.ts`, `messageDeletes.test.ts`,
  `openWords.test.ts` and `putRight.test.ts`. `queue/db.test.ts` closes the database.
- `node scripts/group-membership-browser-smoke.mjs`: real headful Chromium,
  production UI/socket/state helpers, scoped auth, actual IndexedDB transactions,
  desktop CSP; controlled HTTP/socket peer (not live users).
- Run broader calling/browser checks when changing shared imports or reconnect
  ordering. Build static web and Tauri frontend as appropriate; neither proves a
  native WebView or physical microphone/device test.
