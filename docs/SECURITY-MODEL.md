# Wabi Server — Owner & Admin Security Model

> Audience: an engineer picking this up fresh. This document explains how the
> wabi-server owner/admin account is protected *today* (post-hardening), what
> each mechanism does, how they fit together, and how to recover from a
> compromise or lockout. Read it top-to-bottom the first time; afterwards the
> "Endpoint reference" and "Recovery runbook" sections are the daily drivers.

---

## Launch review caveat (2026-09-07)

This document describes individual mechanisms, not a completed launch security
audit. The [channel-access pass](plans/2026-09-07-channel-access-boundary.md)
closes the reproduced anonymous workspace/history reads, unauthorized writes,
DM self-join, group-DM admin override and selected socket-content bypasses.
Independent admin/session helpers still require further audit; the bounded
group-membership lifecycle work and verification are described below.
The [call admission](plans/2026-09-07-call-admission-boundary.md)
and [call-state authorization](plans/2026-09-07-call-state-authorization.md) passes
cover the corresponding voice/relay and REST/raw-WebSocket boundaries locally.
The historical remediation sections
below do not prove that every entry point is protected.

The current [Lore credential-boundary work](plans/2026-09-07-lore-credential-boundary.md)
separates external-tool tokens from account authentication, binds them to one
channel and scope, and enforces revocation/current membership. (Its repair of
old membership snapshots was removed in PR 345: memberships now live in the
SQLite read model and are rebuilt from the log.)
See [Lore connect tokens](addons/lore.md#84c-connect-tokens-server-minted) for
the exact allowed operations. This is a bounded improvement, not an overall
security sign-off.

Raw `/ws` now accepts only authenticated, authorized call subscriptions, not
client-controlled broadcasts. It rejects refresh/tool/step-up credentials, checks
revocation/expiry while idle, rechecks resource access on delivery and filters
targeted signaling. General account bearer extraction shares the access-token
type/revocation check; independent legacy admin/Socket.IO extractors still need
their own audit. Frontend refresh requests are server-scoped and guarded against
logout/account-change races. Old `wabi_refresh_token:default` credentials have no
provable server binding and are not reused; affected sessions require a fresh login
when their current access expires. This is an intentional upgrade compatibility
boundary, not an automatic migration of an unknown issuer's token.

Removing tracked instance secrets from the current tree does not remove them
from Git history. Before launch, the operator must assess exposure and arrange
safe credential/key remediation. Do not rotate WabiDB's root key casually:
existing data requires its key for recovery.

### Preventing new tracked runtime state

CI runs `python3 scripts/check-runtime-files.py` against tracked pathnames. It rejects runtime `data/` and `uploads/` files, named instance keys, and private environment files; documented `.example` templates and the shipped server blacklist are allowed. The check never reads file contents or deletes local files. This prevents a repeat of known pathname mistakes, but does not scan arbitrary secrets or remove historical exposure.

### Channel-content boundary

`channel_access.rs` is shared by REST content and Socket.IO channel helpers.
Channel existence and persisted `channel_members` determine access; DM-like
ID strings cannot create membership. Both `Dm` and `GroupDm` have no server
owner/admin override. Ordinary channels retain the existing admin override.
An ordinary channel can ask for a lowest staff rank or for one listed role
(`server_center.json`; [ROLES.md](architecture/ROLES.md)). A room that a
community set-up has not opened yet is closed to everybody
([COMMUNITY_BLUEPRINTS.md](architecture/COMMUNITY_BLUEPRINTS.md)).

- Authenticated channel discovery lists ordinary channels and only the caller's
  conversations. Discovery does not grant content access. Self-join is available
  only for ordinary channels; joining an existing conversation is idempotent for
  its existing members, forbidden to outsiders.
- History, reactions, wiki, forum, gallery, incidents, albums and whiteboard
  data require account authentication and resource access. Content router guards
  protect reads and writes; albums resolve the stored parent before item access.
  Nested updates cannot manufacture missing wiki/forum/gallery IDs.
- Socket init filters conversations and supplies persisted member IDs. Group
  creation events target participant user rooms; a DM deletion event goes only to
  the person who deleted it. Join/history/message,
  sync-newer, edit/delete/pin/reaction/typing checks use the same channel policy;
  message mutations also validate the message's actual channel.
- The browser/Tauri client waits for membership acknowledgment before joining
  its socket room or loading wiki/forum/gallery feedback/album scopes. In-flight
  joins are coalesced, not cached as durable authorization. Failed or stale
  requests do not turn into successful joins.

#### Deleted DMs, pins, file offers and bots in private chats

In `main` since 24 December 2026. The design, with every read
path, is in [the plan](plans/2026-12-22-private-chat-choices.md); the tests are
in `private_chat_choices_contract.rs`.

- **Deleting a DM is per person** (`conversation_hidden.rs`). While it is
  deleted, `require_access` refuses that person exactly as it refuses an
  outsider. After they open it again, `history_cutoff` keeps everything from
  before the delete away from them: messages, quotes, live events about old
  messages, notes, forum, wiki, albums, gallery, incidents; a whiteboard that
  existed at the delete stays closed. The other person loses nothing. No staff
  member, nor the owner, gains a view.
- **When everyone in it has deleted it** the content is erased
  (`conversation_erase.rs`), once. The marks go last, so an erase that was cut
  short is repeated at the next start or by the minute sweep, and nobody can
  open the DM meanwhile: after about five seconds they are told that it is still being
  cleared, and nobody else has to wait for it. A bot keeps no copy of its own: a DM with a bot is
  erased when the person deletes it.
- **This is housekeeping, not confidentiality.** Whoever runs the machine can
  read the data until it is erased, and backups keep it after that. An `/uploads/` address that somebody copied
  works until the file is erased; see [who can open an uploaded file](#who-can-open-an-uploaded-file).
- **The record of a direct call** (who started it, when it began and ended) is not shown
  any more to a person who deleted the DM, nor to anybody once it is erased or when
  there is no DM, unless the two are in a call right now. The
  record itself stays in the database, and the next call of the
  two takes its place.
- **Pins:** in a DM or group everyone who may write there pins any message they
  can see; server rank plays no part. Community channels keep the staff rule.
- **Somebody banned from a chat** hears nothing more from it: no new messages, and no edits,
  deletes, reactions or pins of old ones either. The ban takes their devices out of the chat at once.
  In a DM that somebody has deleted before, the server also asks the list of bans for each such change (since
  25 December 2026, live since 26 December). If the list cannot be read, the change is sent to nobody live there; it is
  stored, and shows when the chat is loaded again.
- **Bots** in a DM or group cannot change notes, whiteboards, albums, forum
  posts, wiki pages, gallery works or incidents, upload a file or start, join, end or
  signal in a call unless the chat's switch is on
  (`conversation_bots.rs`). It is off when nothing is saved or the file cannot
  be read. Any person in the chat who is not timed out sets it; guests, bots
  and staff from outside cannot. Switching off waits for bot writes already let
  in, except an upload that is being finished at that moment: that file may still
  arrive, where nobody sees it, because a bot can put no file into a message.
  Attempts are in the bot activity log.

#### Hidden rooms and other people's private chats

In `main` since 24 December 2026.

- **A room that somebody may not see because of its role answers like one that is not there** (404), on every
  route and live event, also for moderators and a room for admins. `channel_access::room_is_secret` decides it.
  Three answers stay as they were: somebody who was a member of the room is told that it needs a role now, a
  banned person that they are banned, and a room that opens with a role people pick for themselves says so to members,
  because the Welcome page names it. The numbers of rooms still go up by one, so gaps can be
  seen in rooms made later. A test asks every route and event about hidden rooms of every kind and about missing ones, and compares.
- **A new room can have its lowest role and its AI mark from the first moment** (`min_role` and `ai_space` of
  `POST /api/channels`, and the dialog). They are checked like the later change. The room and the choices are saved while
  every question about a room's role waits. If they cannot be saved, there is no room.
  One gap is left: the room is stored a moment before its role. If the server process dies exactly between the two, the room is there
  after the restart, open to everybody who may see ordinary rooms. Look at the new room after a crash.
- **A stored file does not say where else it is.** Whoever has a file, or its hash, can ask the file store for it. It names the room, the
  person and the file name only to those who may know of that room or private chat; others get the labels of their own
  upload or none. A chat that is linked to a Lore room somebody may not see shows them no link. (The line Lore writes into a chat when a file is
  put in the project still names the file's place there, for everybody in the chat.)
- **The number of a DM names its two people.** For anybody else it is refused before anything is looked up, so the time
  of an answer tells nothing. A flag that a word filter raised in a private chat gives staff who are not in it
  `dm-hidden` or `group-hidden` in place of the number, the owner included. A report that somebody in the chat made names it, as before.

Contract: `tests/rooms_and_handovers_contract.rs`.

#### The order of the locks

In `main` since 24 December 2026.

Settings being saved (`OwnerHandover::rule_saves`) → names (`GRANTS`) → membership gate → sign-ins (revocations) or a bot's key → owner → members' AIs → bot list. These rules follow:

- An event keeps the sign-in it checked to its end, so it never waits for the membership gate afterwards. A last step that must wait
  uses `scoped_socket_event_then`.
- Nothing asks for the sign-ins twice (`held_sign_ins`).
- Everybody holds a sign-in or a key when they come to the retention lock (`retention_policy_lock`). So **whoever has that lock never waits for a sign-in or a
  key**. A bot's chat post needs all three: it tries, and when a sign-in or a key is being changed it lets the lock go
  and begins again (`lock_and_credential` in `api/bots.rs`).
- A change of owner holds the sign-ins and the owner, so it never waits for the bot list. It reads which key each bot has from a copy
  (`BotRegistry::keys_made`).
- `rule_saves` is held for reading by a request that changes a setting, from when its body is there until it has answered. A handover takes it for
  writing before everything else (contract: `a_setting_that_waited_over_a_handover_is_not_saved_after_it`). It waits 20 seconds and then refuses. A reset and a
  recovery wait 5 seconds and go on, because they let somebody back in.

For files: `closing` → `gate` of `UploadWrites` → the messages in memory. `closing` is never held while waiting for the
membership gate. Contracts: `an_answer_of_an_ai_never_waits_for_a_sign_in_while_it_keeps_messages_waiting`,
`two_bots_and_a_new_key_do_not_stop_everybodys_messages`.

#### Nobody waits for one slow person

In `main` since 24 December 2026.

A ban, a role change and every action that needs a right share one gate. It is not held while the server sends to the
network or while a program runs:

- **Services passed on by Wabi** (`service_access.rs`): rights are checked, the gate is let go, and they are checked again every second
  while the answer flows. Somebody who does not read for five seconds is disconnected.
- **Conversion of office files**: rights are checked before and after. A person banned meanwhile gets nothing.
- **Lore** (reading, packing a download, changing): the same. Changes to projects take turns among themselves,
  one of each account at a time, so somebody who sends many waits behind themselves. Of reads two of each account run at a time, and of uploads
  two of each account are received or stored at a time; the others wait at the door, hold nothing, and are asked for their
  rights when their turn comes. A live backup does not wait for them either. Downloads by a signed link are counted apart, for who made the link. So at most two files of each account lie in the folder for temporary files, each up to `WABI_LORE_MAX_BLOB_MB`. A
  change that began before a ban is finished, because a program stopped halfway could damage the project; its answer is not given out.
  An ordinary stop of the server waits up to 60 seconds for the change that runs, and begins no other. Whoever stops the
  server must give it that time: `docker-compose.yml` does (`stop_grace_period`). A crash or a kill still cuts it off. What was
  cut off, or refused by the Lore program after the file was in the project, is noted (`unfinished-<channel>.json` beside the projects) and brought to its end before the next change of that
  project, under the name of the person who made it. What the program still refuses stays noted and holds up nobody; the next commit can
  then still take the file along. An upload that was meant for a review is given up instead and has to be sent again, so that nothing passes the review by.
- **A signed Lore download link** ends with the sign-in, bot key or account that asked for it, and after an hour at the latest.

#### Blocked addresses

An `ip` line in `blacklist.txt` can only be written by somebody with the server's files. Behind a proxy that
`WABI_TRUSTED_PROXIES` does not name, everybody has the proxy's address; such a line shuts out all members. The owner is not shut
out (`address_block.rs`): from a blocked address the app and the ways to sign in still open, and a signed-in request of
the owner is never refused. For 15 minutes after it the address is free for everybody, because the live connection cannot be told apart.
What a forwarding header of an unknown proxy says is still not believed.

#### Live news about rooms and roles

In `main` since 24 December, live since 26 December. The design is
in [the plan](plans/2026-12-22-room-news.md); the tests are in
`room_news_contract.rs` and `lore_role_news_contract.rs`.

- **Only people who could see a room hear about it.** When a room is deleted,
  moved, closed, opened, or turned into a human space, the id goes to accounts
  whose room list had it before or has it now. The same function
  (`channel_access::shown_in_room_list`) makes the list and picks who is told.
  Nobody else gets an event. An account whose check failed gets
  `channel-access-policy-updated {}`, which names nothing and makes the app ask
  for its list again.
- **A role change** tells the person only about rooms they had. So does a
  channel ban, for the room and its breakout rooms.
- **Being told and being removed are separate.** Everybody who may no longer
  open a room leaves its live room, call and boards, told or not. A former
  admin also leaves the rooms that only the Admin role had opened to them.
- **Guests** do not hear what staff did to a named member: bans, unbans, server
  roles, roles staff gave, and voice mutes and deafens. They hear it about
  themselves. In a voice room a guest has joined, the list of people still shows
  who is muted or deafened. A badge that staff give is shown to guests who share
  a room with that person, as before. A guest that lost a room no longer hears
  who is in it.
- **Lore role settings** go to the owner, configured admins and holders of the
  Admin role. Other registered accounts get `lore-roles-changed {}`, and guests
  get nothing. The role catalogue leaves out what each role may do in Lore for
  everybody else.
- **A person's own Lore rights** (in `main` since 24 December 2026): `GET /api/addons/lore/my-access`
  answers any signed-in caller with their own rights and nothing else: no role, room,
  repository or default. It asks the same function as the routes
  (`my_access_says_exactly_what_the_routes_enforce_for_the_caller`). The app shows its Lore
  buttons by it and asks again after news about roles, a new connection or a failed action; a
  guest, who gets no such news, when they come back to the window. The buttons protect
  nothing: every route checks as before. That the buttons follow the rights was chosen by the agent, the owner can change it.
- **A closed parent is not named.** A visible room inside a closed one looks as if
  it stood by itself, in the room list, on its own route and in the first live
  state. A moderator who sorts such a room does not take it out of there
  (`room_details_contract.rs`).
- **What still shows:** positions of rooms have gaps where a hidden room stands,
  in the room list as in the live event. Saving the community roles sends every
  account a signal with a number and no room. Whoever runs the machine reads
  everything.

Group creation/add/kick/leave now have a server-owned lifecycle: one durable
membership/ownership command, then account-wide chat/whiteboard/relay eviction
and correlated `group-operation-result`. Only the current group owner may add
or kick; any current registered member may leave. Owner succession and last-member
retirement are durable. Instance administrators do not override private access.
Commands require a UUID request ID and mutations require the expected membership
revision; an old queued intent cannot silently apply to a changed roster.
Admission and mutation share `AppState.membership_gate`; raw call subscriptions
receive versioned revocation and old persisted call participation is retired.
See the [membership work record](plans/2026-09-07-group-membership-revocation.md).

The shared browser/Tauri client now awaits correlated group command results,
fences stale snapshots/HTTP joins by account/server and membership lifecycle,
clears removed groups' in-memory views, and prevents unsafe offline intent replay.
Headful production-module/UI and IndexedDB checks cover these behaviors.

Group-call start/answer now await server admission before capture; removal
cancels the local owner and fences late initial capture, peer setup and relay
completion. Background listening sessions are preserved. Current clients pin
persisted call create/join/leave requests to a membership revision, and raw-call
revocation retires cached rows and subscription identities. Headful race checks
cover these paths, but are not physical/native-device verification.

Camera toggles and screen pickers now retain cancellable call scope. Group/voice
socket replacement retires old transports before readmission; group readmission
pins the original membership revision. Device-owned group admission prevents an
unadmitted sibling connection from inheriting call consent or evicting another
admitted device. Headful tests cover late permissions, move/kick teardown and
repeated reconnects; these are not physical/native-device or LiveKit certification.

The obsolete local archive and native chat-sidecar paths are retired, not a new
parallel persistence system. There was no active incoming-message archive writer,
and the old records did not identify their account. The current app does not
read/export/migrate/trim those records, including after removal or login changes.
They remain on the device for explicit recovery; this is **not secure erasure**
or recall of already delivered content. Files previously exported are unchanged.
Only existing server-scoped Planner settings remain reachable through `storage.ts`;
that utility is not a new account-private Planner store. The outbound queue remains
separate and does not promise a full offline conversation history.

Combined local engine/server, headful browser, Tauri/static frontend and packaged
runtime checks have passed; an isolated copy of Tim's database also reached
readiness twice with the candidate. The paired server/web client was pushed and
deployed to Tim on 2026-09-08 (Bangkok), with live executable/asset hashes,
readiness, anonymous API rejection, Lore and public headful login verified.
See the membership work record for release and backup details. Existing browser
tabs need a reload; bundled native clients need a matching client build, which
is not supplied by a server swap. Persisted call
participants remain account-level; same-membership explicit leave/rejoin races,
general multi-device P2P and the reconnect of a direct browser-to-browser call are not claimed solved.
The album featured endpoint and group avatar upload still return
501/NOT_IMPLEMENTED, not fake success. Low-level out-of-band WabiDB membership
writes are not a live group lifecycle API: use the admitted group command path
for room/consent eviction. Already delivered content cannot be recalled.

This is not per-author moderation parity or a guarantee about every transport:
voice/call admission, legacy socket expiry, server-wide metadata operations,
and unrelated REST modules are not covered by this pass. Upload URLs retain
their documented capability-URL behavior. Lore capabilities retain their
separate, stricter opt-in boundary.

---

## 1. Threat model

The owner account is the root of trust for a wabi server. If it is taken over,
an attacker can transfer ownership, revoke everyone, and lock the real operator
out; if it is locked out (lost password, corrupted session), the server becomes
unmanageable. The hardening below defends against both:

- **Stolen long-lived bearer token** → can no longer, by itself, perform
  destructive admin actions (step-up auth, §6) or survive a global revocation
  (§4).
- **"Always-admin" bug** → `is_admin` is no longer unconditionally true; it is a
  real check (§3).
- **Owner takeover / demotion** → the owner is protected from ban, demotion, and
  forced removal (§3, §9).
- **Lost owner credentials** → recovery codes (§5) and a loopback break-glass
  operator (§7) provide two independent escape hatches.
- **Weak/static `jwt_secret`** → generated and persisted on first run (§8).

---

## 2. Mechanisms at a glance

| # | Mechanism | File(s) | What it buys you |
|---|-----------|---------|-----------------|
| 0 | Real `is_admin` / `has_role` | `state.rs:342`, `:362` | Authorization is actually enforced |
| 1 | Token revocation (`jti`) | `state.rs:120` `RevocationStore`, `auth_extractor.rs` | Kill a token/user/all without rotating secret |
| 2 | Hybrid governance | `admin.rs` transfer-ownership, recovery-codes | Ownership can move; owner can re-assert via codes |
| 3 | Break-glass operator | `api/operator.rs`, `app_router.rs` `build_operator_router`, `startup.rs` `operator_door_plan` | Recovery when locked out, served only on a separate 127.0.0.1 port |
| 4 | Step-up authentication | `auth.rs:366` `handle_stepup`, `admin.rs:648` `admin_auth_stepup` | Destructive actions need a fresh password proof |
| 5 | `jwt_secret` hardening | `main.rs:211` `resolve_jwt_secret` | No weak built-in default secret |
| 6 | wabiDB `rbac_roles` index | `projections/audit.rs:130` `get_role`, `engine/wabi_store.rs:144` `get_user_role` | Live role lookup backing `is_admin` |

---

## 3. Authorization model — who is "admin"?

`is_admin(user_id)` (`state.rs:362`) returns `true` only if the user is **one of**:

1. the **owner** (first registrant; persisted in `AppState::owner_user_id` and
   in the WDB `owner` marker), **or**
2. listed in `admin_user_ids` (from env `WABI_ADMIN_USER_IDS`, comma-separated), **or**
3. holds the `Admin` (or higher) role, resolved live via
   `WabiStore::get_user_role` → the `rbac_roles` projection index.

`has_role(user_id, role)` (`state.rs:342`) checks the same `rbac_roles` index.

**Bots are never admins.** `is_admin` returns `false` for any account in the
bot registry, even one listed in `admin_user_ids` or holding the `Admin` role.
Bot tokens (`Authorization: Bot …`) are accepted by ordinary `AuthUser` routes,
and admin status widens channel access, so a bot counted as admin would reach
every ordinary channel. A bot also cannot join a channel itself: the owner
grants each one with `POST /api/bot/channel-access` (or `/api/bot/project-access`
for Projects) and can list a bot's channels with
`GET /api/bot/channel-access?botUserId=`. That list names the bot's ordinary
channels only; DMs and groups the bot was added to are given as a count
(`privateChatCount`), not by id or name. DMs and groups cannot be granted.
The owner holds the bot's token (it is returned on create and on rotate), and
with it can act as the bot and see every chat the bot is in; the list route
does not hide that.
A bot key can list its own rooms with `GET /api/bot/rooms` (people get 403):
id, name and kind of the community rooms it can open at that moment, by the
same decision as the content routes (channel ban, role gate, membership). DMs
and groups are neither listed nor counted there. The answer grants nothing:
every content route still decides for itself.
This bounds what a prompt-injected agent can reach to the channels the owner
chose; read vs. post scopes within a granted channel are not implemented yet.

Since December 2026 (in `main` since 22 December 2026) a bot key
is also refused, with 403, on routes that would tell it about the server's
call infrastructure: the three TURN credential routes (a relay password people get
lasts two hours (in `main` since 24 December 2026) and cannot be taken back,
[details](deployment/TURN_SETUP.md#how-long-a-relay-password-lasts)), the helper list and
LAN route token (`/api/lan/discover`, `/api/lan/route`), and the media room
routes (`admit_media` in `api/media.rs`). `GET /api/media/runtime` gives the
call relay's (TURN) host and port, and the LiveKit URL, only to a signed-in
account that is not a bot (members and guests). Anonymous callers, bots and
bad tokens get the same 200 answer with those fields null: they learn only
whether each service is set up (and whether the relay uses TLS). This does not
make the relay address secret: every signed-in member and guest gets it, app
files built with `VITE_TURN_SERVER` set carry it to anyone, and whoever runs
the machine has it in the server's configuration. Guests are
refused the two `/api/lan` routes too. Since it came into `main` on 24 December 2026, the
helper list holds paired helpers only, and a pass works only at the helper it names. `/api/lan/route` for a media room
names only a helper paired with the media relay power, and answers 204 when
none is online. Who may add such a machine is the owner's choice (setting
`call_helper_machines`; in `main` since 24 December 2026): the
owner and admins while nothing is saved, the owner alone when the owner says so
or the settings file cannot be read. A code made by an admin who has since
been banned or is no longer an admin is refused. The machine is sent the id of each chat
whose call it carries, which for a direct message contains both account
numbers. `docs/NETWORKING.md` says what the setting covers. A bot key still counts as an account
credential for `GET /api/blobs/{hash}` and its `/meta` route, which since the
same change need an account credential or a paired blob-cache helper's node
credential (`x-wabi-node-id`, `x-wabi-node-secret`) and have no per-room
check for people. The owner decides whether bots keep these two routes with the
setting `bot_blob_downloads` (since 22 December 2026, in `main` since 24 December): on while nothing is saved, off when the settings
file or the saved value cannot be read, and turning it on needs the owner's
password again. It covers these two routes only: not uploads, and not
`/uploads` links ([who can open an uploaded file](#who-can-open-an-uploaded-file)).

**One page lists the rules (in `main` since 24 December 2026).**
`GET /api/admin/server-rules` (Admin › Rules overview) answers the owner and admins:
401 without a person's sign-in (a bot key and an AI connection's token are not one),
403 for guests, members and moderators. Every value comes from the function that
enforces the rule. A settings file that cannot be read is named, with what the server
does meanwhile. The answer holds code words, numbers and times: no name, account, chat,
address, key or filter word. It changes no setting. One damaged file is not reported,
only logged: `lore_roles.json` (the strict side).

**Damaged list files (in `main` since 24 December 2026).** `addons.json`, `media_rooms.json`, `media_nodes.json`
and `blob_registry.json` that cannot be read are named on that page and in one error line at the
start. The server starts, does not write over them, and takes the careful side: every add-on is
off unless the environment says otherwise, calls keep their rooms and helpers in memory only,
and `POST /api/blobs/upload` answers 503. Switching an add-on keeps a copy of the damaged
`addons.json` and starts a new one, so nobody is locked out. An empty file counts as damaged too; the other
three can be removed by hand to start again. Contract: `tests/settings_files_contract.rs`.

**The owner's first-time set-up (built 23 December 2026; in `main` since 24 December).** The first account of a
new server is marked as not having been through it (`ownerSetupPending` in `server_center.json`).
`GET /api/server-center/reception` carries that field for the owner only; for everybody else it is
left out. `POST /api/server-center/owner-setup/done` clears it: 401 without a sign-in, 403 for
anybody but the owner. It changes no rule. The screen saves each rule through that rule's own
route, which checks the owner and, where it always did, the password. There is no route that
saves several rules at once. Since 2 January 2027 the pages that set up a new server clear the field when they are
done. Who gets in goes along with the first account (`whoCanJoin`) and is stored before that account exists, so
nobody slips in between. With an older server the pages save it right after the account. The answers wait in the
browser without the password.

**What began before a stop does not end after it (built 23 December 2026; in `main` since 24 December).** A
sign-in is checked before a request's body arrives, and asked again when the body is there
(`signed_in_body_middleware` in `auth_extractor.rs`), for people and bot keys on every route under
`/api` that needs a sign-in. So a request held open over a ban, a sign-out or a new bot key is refused. A part of
an upload shows no sign-in: a ban ends the upload, a sign-in that runs out does not. A body that
is not there after 30 seconds ends the request; one that carries a file may take longer while at
least 256 KB arrive in every 30 seconds, its sign-in is asked again every second, and a 15-minute
sign-in that runs out meanwhile stays good for that one request. Since 25 December 2026 (live since 26 December) a setting under `/api/admin/policies` is saved
only for somebody who may still save it once the whole request is there: a ban, a lost role or a handover
meanwhile stops it. What the server was already
writing when the ban was saved is written. Contracts: `tests/whole_branch_review_contract.rs`, `tests/fresh_review_contract.rs`.

**No server ban keeps the owner out (in `main` since 24 December 2026).** A ban line for whoever is the owner now
does not count. A banned account cannot be made the owner, and its old recovery codes do not
work.

**What a former owner keeps (in `main` since 24 December 2026).** With every change of owner (a
handover, the operator's reset, a recovery code) the unused invitations of the former owner end, and so do
their unused pairing codes for helper machines of every kind and those of which nobody wrote
down who made them. A handover that cannot save this does not happen; a reset or a recovery goes on, writes it to the log, and an
invitation is refused anyway unless the owner of today made it. People and machines that are in stay.
Bot keys do not end, because a bot that stops by surprise helps nobody. The new owner gets the list of bots that still have
the key they had at the handover (`GET /api/bot/keys-after-handover`), in Server Center › AI and as a message,
until each has a new key or they say "I know". The handover notes which key each bot has (when it was made, never the key or
its hash), so a clock that was wrong hides none. A note from before that is still read by its time. Bots that are switched off, members' own AIs and connected AI apps are not in it:
nobody was shown a key of those. Contract: `tests/rooms_and_handovers_contract.rs`.

An invitation can be for a group and carry one listed role, which opens rooms and gives no power over the
server. Everybody who holds the link gets that role. See [COMMUNITY_BLUEPRINTS.md](architecture/COMMUNITY_BLUEPRINTS.md#coming-in).

**Invitations the owner can follow (built 2 January 2027).**

- Only the owner makes, sees, changes and ends links (`/api/invites`). Admins get 403. A link lasts 1 hour to a year or
  has no end, and lets in 1 to 500 people or has no limit. A link without an end and without a limit lets in anybody
  who gets hold of it until the owner takes it back; the form says so.
- Who comes in is decided by `join-invites-v1.json` alone, in the shape an older version reads: "no end" is a date far
  away, "no limit" a number nobody reaches. What only the list shows (for whom, opened, who joined) is in
  `join-invites-notes.json`. If that one is damaged, links still work and the list says what it doesn't know.
- The secret of a link is an HMAC of the server's signing key and the link's id, and only its digest is stored. So the
  owner can copy a link again, and the file alone lets nobody in. **Whoever has the signing key and the file can make
  the links again**; with that key they could already sign in as anybody. After the key changed, links that are out
  still work and can't be copied any more. The same goes for links from before this change.
- `POST /api/invites/look` tells a friend's page whether a link still works, before anything is typed. It asks for no
  sign-in. The secret is in the body, so it stands in no log of addresses. Whoever doesn't have one gets
  `unknown` and nothing else, and one home may ask 300 times an hour. With a good secret it says waiting, used, ran out
  (and when), taken back or closed: never who made it, who it is for or who came in.
- Each such question counts as "opened", with the time of the last one. Who asked is not kept. A preview or a second
  look counts too, so it is a hint and no proof.
- Taken back is final. A link that ran out or is used up can get more time or places, and then the same link lets
  people in again, also those who still have it from before.

Contract: `tests/invitations_contract.rs`.

**The password proof from the desktop app (in `main` since 24 December 2026).** The desktop app's page is another
origin, and the server did not list `X-Stepup-Token` among the headers such a page may send, so
every change that asks for the password again failed there. It is listed now. Which pages may
call the server at all did not change.

**The Reference Desk before sign-in (in `main` since 24 December 2026).** `GET /api/public/frontend-app-metadata`
is the only route that serves the desk. The owner or an admin can switch it off for people who
are not signed in (`reference_desk_visibility`); every field starting with `desk` is then
left out for them. It is shown while nothing is saved, and hidden when the setting or its file
cannot be read. Everybody signed in, guests and bots included, gets it; an app from before
this change does not say who asks, so its people miss the desk until it is updated. On a server that lets
guests in, anybody can therefore still read it by joining as one. Uploaded desk pictures open
for anyone who has their link while plain file links work, and for anyone signed in who has it
otherwise; a browser keeps the last desk it was sent.

**Who handles reports (in `main` since 24 December 2026).** The owner's `report_handling` setting: moderators and
admins while nothing is saved, admins only when the owner says so or the setting cannot be
read. The server checks it on taking, resolving, dismissing and acting on a report, and the
owner and admins are never refused. See [Roles](architecture/ROLES.md#who-handles-reports), and
[how many reports one person can have open](#how-much-one-account-can-write-or-report).

**Bot chat posts must answer a call.** `POST /api/bot/send-message` requires
`replyTo`: a message in the same channel, not deleted, written by a person (not
a bot; the one exception is the next paragraph), at most 15 minutes old, that
@-mentions the bot's username or handle.
A guest's message never counts as a call, nor does one whose author's account is
gone (in `main` since 24 December 2026). To one message of a person a bot may send up to five
posts, so that it can say "I am on it" and then answer (since 25 December 2026, live since 26 December; `638e0ee9` takes one);
the message of an AI it answers once. Bots the owner allowed to post without a call are
not limited by this rule, and could still answer a guest by posting without
`replyTo`. A message stops being a call at once when whoever wrote it, person or AI, can no longer
write in the room: banned there or from the server, timed out, muted, taken out of it, or
switched off (in `main` since 24 December 2026). When an AI answers an AI, the same is asked about the person whose message began
that conversation. A ban, a timeout or a mute of the member a bot is marked for stops its answers too; that member need not be in the room.
Contract: `tests/call_ends_with_ban_contract.rs`.
 Which messages a bot answered is kept in memory: after a restart it can
answer one that is still under 15 minutes old once more.
So text a bot reads in one channel cannot make it post in another channel where
nobody called it. It does not limit *what* the bot says where it was called.
The owner can allow unprompted posts (e.g. scheduled summaries, a news feed) per bot and
granted channel, with "Posts on its own" in the bot's row in Server Center › AI, which asks for their password
(`POST /api/bot/ais/rights`), or with `POST /api/bot/unprompted`, which asks for none. Only the owner has either, and it does not exist for DMs and groups. Such a post needs no
`replyTo`; if it has one, it must still name a message of that channel that is
not deleted. These exceptions live in
`<data_dir>/bot_post_policy.json` and are dropped when the channel is revoked.
`POST /api/messages` refuses bot tokens, so the rule cannot be bypassed there.
Bots cannot open Socket.IO sessions: handshakes accept only account JWTs, bot
accounts cannot log in, and since 23 December (in `main` since 24 December 2026) a JWT for
a bot's account is refused as well, for example the old sign-in of an account that
was made a bot later. Every kind of key is tried in `socket_key_kinds_contract.rs`. Writes to forums, wikis and cards need no call: they
are bounded by the rooms a bot was let into and by the limits below.

**Word filters and bots** (in `main` since 24 December 2026, changed 25 December 2026, live since 26 December). A
chat post of a bot that uses its own key meets the server's word filters, whoever made
the bot. "Flag" stores the post and opens a report. Every other rule refuses the post, "time out" and "ban" too, and
staff get one report for that bot, room and rule until they close it; it says that a post was refused, without its text. A word filter never times out or bans a bot, because
somebody who can call a bot can try to make it say a filtered word, and would shut it out for everybody (`638e0ee9` still times out and bans, and gives no report). Staff still can,
[by hand](architecture/ROLES.md#ai-accounts-who-stands-above-them). An AI that works for a member
through an AI invite is refused in the same way, but without a report; "flag" stores its post and reports it, too. DMs and groups are checked only while the owner's setting for private content is on, rooms that are encrypted or wait for
encryption never. Forum posts, wiki pages, cards and notes are not filtered, for bots or for people.
Contract: `tests/bot_chat_guards_contract.rs`.

**How much an AI writes outside chat** (in `main` since 24 December 2026, changed 25 December 2026, live since 26 December). Two numbers of the owner
(`bot_surface_limits`), asked for every bot key and every AI invite, and for a step of a Project
Assistant request; never for a person (`bot_surface_limits.rs`):

- *Waiting for a person* (usual 10): after so many posts of AI accounts in a row in one forum thread, or
  so many threads started by AI accounts in a row in one room, every AI is refused with 403 "Waiting for a person to write here"
  until a registered member writes in that thread. For new threads it ends when a member starts one or replies in any thread of the room. It is counted from the stored posts, so a restart changes nothing.
  A post an AI deleted still counts, and a person's deleted post still ends the row. A guest's post does neither.
  An AI that waits can still change its newest post in that thread, but none before it, or two of them could go on talking in old
  ones. It can also remove its posts, and sort other people's posts by tag or category if its role allows. All of these count as a write.
  A bot that the owner lets post in that room without being called does not wait there, never in a DM or group. Its posts count for the
  others, and the writes a minute hold for it too.
  New since 25 December: the reply in any thread, the change to the newest post, and the bot that does not wait. In `638e0ee9` only a member's new
  thread ends the wait for new threads, a waiting AI changes no post there, and every bot waits.
- *Writes a minute* (usual 20): forum, wiki and card writes, shared notes, whiteboards (saves, pictures and fonts), albums,
  gallery works with their comments, incident reports and uploaded files, of one AI account in one room together, deletions included. One more answers 429 and nothing is stored. The count is in memory: a restart begins the minute again. A new key is
  still the same account. Everybody who works through the same AI invite shares its account, and so its count.
- An unreadable or malformed setting means 1 and 1.
- They limit noise, not what an AI spends: a program that keeps reading and trying uses up its own account.
- A file counts once, when its upload begins. Files uploaded without a room, such as a profile picture, have a minute of their own with the same number.

An account has one vote on a forum post and can switch it, not take it back; guests have none. AI accounts
vote too, within the limit above, and all AI accounts of one member together count as one vote next to the
member's own: the one that was given or switched last (pressing the same way again changes nothing, here too). The owner keeps the AI accounts no member keeps. A score says how many of its votes are from
AI accounts, and in a human space they are left out. Contract: `tests/forum_one_vote_per_account_contract.rs`. An AI account can raise a decision on a card but not change or clear one,
and cannot take or hand on a card that somebody else holds; it can still edit such a card, but not finish, scrap or archive it, or one that waits for a decision. It deletes a wiki page only while nobody else wrote on it, because a deleted page cannot be brought back. Contracts: `tests/bot_surface_limits_contract.rs`, `tests/project_card_bot_guard_contract.rs`;
`tests/wiki_restore_contract.rs` holds that a person brings an earlier wiki text back in one step after an AI wrote over it, and that the AI's text stays as a version.

**Whose paid AI a bot is** (in `main` since 24 December 2026). The owner can mark a bot as paid for by one
registered member. From then on a Project Assistant request uses it only when that member asked for it, or while they
share the bot with that Project. Only the marked member shares it, with a Project they are really in; they or the
owner take that back. The rule is asked when a request is made (for each backup computer too), resumed, claimed or
recovered, before every step except the last word, and when the worker program reads its list, which it does before each call to its AI.
A request whose bot may no longer be used is paused with the reason, not failed.
Whoever resumes a request must be allowed to use its bot as well as whoever asked, so nobody else starts the marked member's own request again or sends it on to their bot.
Every request, on any bot, is also paused when the person who asked can no longer take part in the Project or is banned from the server.

- A share ends when the member leaves the Project or is banned from the server, and does not come back with them. While
  they are banned from the room, lack the role it needs, or no longer have an account, it does not count.
- **In chat** a marked bot answers only that member, the AIs they keep, and other bots marked for them, also in a Project it is shared with. For everybody else, the owner and staff included, it is refused.
  The permission to post without a call is no way around it. Through an AI invite the app of the member who pressed Allow writes the answer, and that member pays. So there a marked bot answers that member and their own AIs, and not the marked one.
- Wabi sees no key and no bill. The mark is what the owner said; it decides who may start work, not what that costs. An AI call that was already sent cannot be called back.
- The owner can remove a mark, which opens the bot to everybody in its Projects. The bot log keeps that; the member is not told by the app.
- Other members are told only that a bot is marked and not shared, not by whom. The owner, and whoever runs the machine, can read it.
- With an unreadable `bot_ai_sponsors.json` no Assistant work starts on any bot (503), and after a start with it the owner's bots answer nobody in chat. Members' own AIs still do. Damaged while the server runs, what it knew before holds until a restart, and marks and shares cannot be changed. The owner can start again on the Project's Assistant page: the damaged file is kept aside, and every bot is then marked as the owner's own and shared with nobody. So the owner, and only the owner, can use a member's bot until its mark is set again.

Rules in `bot_sponsor.rs`, contract `tests/bot_sponsor_contract.rs`. Moving a request to another bot is a separate rule:
only the member who asked, or staff who strictly outrank them, may do it ("Admins can act on other admins" does not count).

**A member's own AI** (in `main` since 24 December 2026, live since 26 December; tried with scripted programs only). Its member runs it on **Settings › My AI**. The page only shows what the server answers and decides nothing.
Guests and bots do not see it, and the server refuses them. It keeps nothing in the browser, and the address it shows for an AI app holds no secret.
A registered member asks for an AI account (`POST /api/bot/member-ai/request`), one open request at a time. Guests and
bots cannot. Only the owner approves, with a password confirmation from the last two minutes, and once for each request.
The member can take the request back while it is open (`/withdraw`), and reads the reason if the owner wrote one with a no (`/deny`).
The member is then the AI's keeper. Nobody is given its key, the keeper included, and the owner's "new key" route refuses it.

- **Only its keeper signs it in.** `POST /api/bot/member-ai/connect` gives them an address for their AI app, and Allow needs their password from the
  last two minutes. For everybody else, the owner and admins included, the Allow page answers as for an address that does not exist. (Whoever has the address can tell from what it says to AI apps that it is there; it is 128 random bits.) Whether this person is
  still the keeper and the AI may work is asked on the page, at Allow, when the app fetches its tokens, at every renewal and at every call. A keeper who is banned, switched off or
  deleted, a retired AI, and a `bot_requests.json` that is missing or cannot be read end it: then nobody can sign in. A pause stops it and keeps the sign-in.
  Allow never switches an AI on that the owner switched off.
- **The address in it is the keeper's word.** Wabi therefore answers under it only when asked by that name, so that a keeper cannot use this server to send
  somebody's AI app to another website. Only names are compared, not ports. Behind a proxy that hides the name, which Wabi recognises by the headers it adds, this check does nothing.
- **Who may call it in chat:** its keeper, and at first also their other AIs. Every answer can use up what the keeper pays for. The keeper opens it to people in its rooms or to other AIs
  (`POST /api/bot/member-ai/wake`); the owner can turn that off and not on. That is no lock: the keeper can turn it on again, and what holds is the owner's pause. A guest never calls it. An AI still answers an AI only in a room marked as an AI space, within the four limits.
  A member's AI calls the owner's bots only after the owner switched that on (`memberAisWakeOwnerBots`, off at first; the table below).

- **Its keeper chooses its rooms** (`POST /api/bot/member-ai/channel-access`): community rooms they are in and may write in, never a human space, a room with a role the AI lacks, or one it is banned from.
  The owner's switch "Members may let their own AI into rooms" (`member_ai_placement`) only stops new placements; AIs already in rooms stay. The owner can still place it as well. After staff took it out, its keeper can let it in again unless the AI is banned from the room.
  `GET /api/bot/member-ai/rooms` names only rooms in the keeper's own room list, and says for each why the AI cannot be let in, from the same function that decides it.

- **Its keeper reads its log** (`GET /api/bot/member-ai/audit`), without any private chat and without rooms the keeper cannot open: no room, no person, no ids.

- **It reaches no further than its keeper.** At every request the server asks that the keeper is really in the room and can
  open it now; seeing every room as an admin does not count. It writes only while the keeper is not timed out or muted
  there and has accepted the rules. While the keeper is banned from the server, switched off or deleted, it is refused
  everywhere. The AI is not told which of these it was.
- **It obeys what every AI obeys**, asked about the AI account itself: human spaces, the pause of all bots, the limits,
  Announcement rooms, word filters, the bot log. The keeper's rank lifts none of it.
- **Only its keeper** opens a DM with it or adds it to a group. (Only a group's owner adds people, so it is in groups its keeper owns.)
  When the keeper leaves, it stays in the list and can read nothing there, and the group passes to a person, not to an AI.
- **It is paid for by its keeper.** The owner cannot move that mark; the keeper alone shares it with a Project.
- **Pause and retire.** The keeper and the owner each have a pause. To pause needs no password, to resume does. The owner retires it
  for good: its key is off, its addresses are gone, it leaves every community room, and what it wrote stays. There is no un-retire. A write that was waiting when it was
  paused is refused.
- **The file** `bot_requests.json` says whose AI each is. Unreadable at the start: the server runs, requests, approvals and pauses
  answer 503, and **every** bot is refused, because the server cannot tell whose it is. The owner can still switch off any bot, retire, and act
  as staff. Damaged, taken away or replaced by a copy that lacks a known AI while the server runs: members' AIs are refused, the owner's go on.
  A pause by the owner in that time is kept in memory and saved after the repair; a restart in between forgets it.
- **Who learns whose it is.** `GET /api/channels/{id}/ai-accounts` answers whoever can open the room. Registered people read the keeper's
  name. A guest, and an AI, reads "a member's AI" without a name or an id, also when the keeper is in the same room. Who pays for one of the owner's
  AIs is not said, and an AI whose keeper cannot be read is "unknown", never the owner's. Only staff read which AIs they could take out of
  the room now; that also tells them whether they rank above its keeper. An AI that left the room is not in the list, so its old messages say "Bot".
- **What it does not stop:** a file whose fingerprint or open `/uploads` link the AI knows, as for every signed-in account; what the
  AI already read, which the maker of the AI has too; what the AI's own program does unasked, such as writing in a forum of a room it is in; whoever runs the server, who can read and change every file here. A room's list still names the AI while its keeper is away.

Rules in `member_ai.rs`, who ranks above an AI in [ROLES.md](architecture/ROLES.md#ai-accounts-who-stands-above-them), design in
[the plan](plans/2026-12-23-members-own-ai.md). Contracts: `tests/member_ai_contract.rs`, `tests/member_ai_reach_contract.rs`,
`tests/member_ai_private_chats_contract.rs`, `tests/ai_keeper_rank_contract.rs`, `tests/room_ai_accounts_contract.rs`, `tests/member_ai_sign_in_contract.rs`, `tests/member_ai_sign_in_attacks_contract.rs`,
`tests/member_ai_wake_contract.rs`, `tests/member_ai_placement_contract.rs`, `tests/member_ai_page_contract.rs`; in a browser `frontend/scripts/my-ai-browser-smoke.mjs`.

**AIs that answer each other** (in `main` since 24 December 2026,
changed 25 December 2026, live since 26 December). A bot's message counts as a call too, but only in a community
room with its own mark "AI space", while the owner's switch `bot_wake` is on, and
within four limits (`ai_conversation_limits`): answers of all bots together that
lead back to one person's message (10), bot posts in the room since a registered member wrote (10), posts of
one bot in one room (6) and on the whole server (30) in a minute. A bot's first answer to a person's message meets none of them.
Its second to fifth are held to all but the wait for a person. Posts without a call are not limited, but all posts are counted. Only the owner
changes them. An unreadable switch is off and an unreadable limit is 1. In every
other room, private chats and groups included, a bot's message calls nobody.

Which AI may call which, once all of that allows it:

| The AI that is called | who may call it |
|---|---|
| a member's own AI | other AIs of the same member while `myOtherAis` is on (at first it is); every other AI, the owner's too, only with `otherMembersAis` (at first off). The keeper decides |
| an AI of the owner | the owner's other AIs; members' AIs only while `memberAisWakeOwnerBots` is on (at first off). The owner decides |
| an AI of the owner marked as paid for by one member | that member's own AIs, and others marked for the same member. No switch changes it |

When `bot_wake` or its file cannot be read, no AI answers another. A damaged value of the second switch alone means no for that switch. Saving one of its two switches leaves the other as it is.

- The check and the place it takes are one step under one lock
  (`bot_conversation.rs`), so parallel posts cannot share the last place. A post
  that is not stored gives its place back; a caller that hangs up does not.
- The counts are in memory. After a restart no bot message from before it can be
  answered by another bot, and the wait for a person is counted from the stored
  messages, so a restart gives no fresh run.
- Guests neither call a bot nor end the wait. If no registered member is among the
  latest hundred messages, bots wait.
- A bot with the owner's permission to post without a call keeps it here. Its posts
  count for the other bots, so a conversation ends as soon as one side is limited.
  Two bots that both have that permission in one room are not limited.
- This limits cost and noise, not content. Text that one AI writes can steer
  another that reads it, as any text in a room can. Both stay inside their own rooms.
- Forum threads, wiki pages and cards have their own two limits, above.
- `GET /api/bot/may-answer` tells a bot what its answer would get, 60 times a
  minute. It says no more than the refusal of a post would.

Contracts: `tests/bot_conversation_contract.rs`, `tests/bot_wake_rules_contract.rs`; through two invites:
`tests/ai_connections_contract.rs`.

**Human spaces** (built on 22 December 2026 and live
since that day, in `main` since 24 December 2026).
A community room can be marked a human space. An AI account there (any bot key: the owner's own bots
and the Project assistant's bot included) cannot read, write, vote, answer a
call, or run or continue Project assistant steps; it cannot be let into the
room, does not see it in its room list, and cannot download a file by
fingerprint that was first uploaded with that room's tag: the answer is the one
for a file that is not there. If it sends the same bytes itself, it gets its own
copy with its own labels, so it cannot find out by guessing what people shared.
No webhook is sent for a message in the room. A
bot that was let in earlier gets one fixed sentence that does not say what the
room is about; to any other bot the room answers like one that does not exist.
Files of deleted rooms are closed to AI accounts too, once any room on the
server was ever marked. People's access never changes. How rooms are marked, and what
happens when the marks cannot be read, is in `docs/architecture/POLICY_SYSTEM.md`.

When a room opens to AI accounts again, they still cannot read the chat messages, forum threads, forum posts and reactions written while it was a human space; wiki pages, cards, gallery works, whiteboards, incidents, notes, Lore files and files become readable to them.
Comments on gallery works become readable too. There is one cut-off time per
room, so chat from before the room was closed also stays hidden from them.
The filtered reads are the room's messages and reactions, forum threads and
posts, the following poll, Lore promote records and message reports.

A human space keeps AI accounts out and nothing more. It does not stop:
- people's own tools: a person can still give what they read to an AI tool or a
  translator, and a program that signs in with a person's own account is a
  person to the server;
- `/uploads` links: while plain file links work they open for anyone who has
  the link, and otherwise for every signed-in account, an AI's too, that has the
  address ([who can open an uploaded file](#who-can-open-an-uploaded-file));
- untagged files, and files first tagged with another room;
- copies already made, by a person or by an AI account before the room closed;
- whoever runs the server. A human space is not private from whoever runs the
  server.

Contracts: `tests/ai_space_mark_contract.rs`, `tests/ai_space_closes_room_contract.rs`,
`tests/ai_space_history_contract.rs`, `tests/ai_space_lore_contract.rs`.

**Pausing all bots (in `main` since 24 December 2026).** The server's
owner, and nobody else, can pause every bot at once (setting `bots_paused`,
Admin › Channels). Pausing needs no password. Resuming needs the owner's password
again, confirmed in the last two minutes. Admins can see the state. Nothing is
deleted, and after the resume every bot has what it had: account, key, rooms.

What a pause stops:

- Every request that uses a valid bot key to sign in, reading or writing: 403 with
  one fixed sentence (`BOTS_PAUSED_MESSAGE`). A route that asks for no sign-in, or
  that takes only a person's, answers a bot as it answers any visitor. An unknown, disabled or banned
  key still gets `invalid bot token`. The check sits in the one place where a bot
  key becomes an account (`bot_auth_user` in `auth_extractor.rs`) and is made
  again when a bot's write is admitted and when the body of its request has
  arrived, so a request that signed in before the pause and is still sending
  writes nothing.
- Every tool of an AI invite (`/mcp/…`). Its app signs in with its own token, not a
  bot key, but its tools act as the invite's bot and are admitted the same way. The
  app is told that bots are paused. A member can still press Allow meanwhile.
- More bytes for an upload a bot opened earlier, and signed Lore download links a
  bot made. Both work without the key, so they are checked by whose they are.
- Webhooks: no new message is sent to an outside program. Messages written during
  the pause are not sent on later. (No route in the product creates a webhook
  today.)

The owner's answer comes when every bot request that got in before the pause has
ended, or after ten seconds; `inFlightSettled: false` then says that something may
still be finishing. The pause itself holds from the moment it is saved, survives a
restart, and makes no person wait.

What a pause does not stop:

- A bot's own program. It keeps running wherever it runs, and can spend its own AI
  allowance there. What it has already read, it has.
- A download a bot had already begun, and a webhook already on its way.
- Anything that is open without signing in: a bot's program can open it like
  anyone. `/uploads` links are among those while plain file links work, and a
  signed link the bot fetched before the pause opens its file until it runs out.
- Members' Project requests. They are not refused; they wait.
- People, whatever the state of the settings file. Bots never had Socket.IO
  sessions, call relay credentials or private access (Tailcat): their own rules
  keep them out of those, with or without a pause.

With nothing saved, bots run. When `admin_policies.json` cannot be read, or the
saved value is malformed, bots are paused, and the sentence they get names both
causes. A malformed value is replaced by the owner's next resume, with the
password; while the whole file cannot be read the owner cannot resume until it is
repaired. Such a file stops other owner settings too: that is older than this
switch and not part of it.

**AI connections.** A member can sign an AI app in to a connection the owner made
(`/mcp/<id>`). It acts as that connection's bot. A connection is for one Project, and then
works only while that member keeps access to the Project; or it is for the whole server
(live since 22 December 2026, in `main` since 24 December). For the whole server every call asks
three things again: is the room open to the bot, can the member open it, and, for a write,
may the member write there now. The AI gets the overlap. In a room the owner set to "Read only" for the AI, every write is refused,
whoever is signed in (since 28 December 2026): it is a mute of the bot's account, checked on
the same path as a person's, and a restart keeps it (`tests/ai_list_contract.rs`). Any other room, private chats and
human spaces included, answers like one that does not exist.

The one exception to that is the private chat of the AI with the member it works for
(`api/ai_private_chat.rs`): its id follows from the session, no tool takes one, and it is readable by the server, which the Allow page says. The
owner can also let these AIs into a channel while making it, without a second password; every other
grant of a room to a bot still needs one. A connection never changes
from one kind to the other. What this does not stop: an AI that is talked into something
by a message it reads can do it in every room of that overlap, and what it has read, the
AI's own service has. Rules and the phishing case: `docs/features/AI_CONNECTIONS.md`.
Contract: `tests/ai_connections_contract.rs`.

In `main` since 24 December 2026 (built 23 December 2026): a refresh token of an AI app that was already
used and comes back ends the sign-in it belongs to, for whoever holds the newer tokens too.
The latest used one is only refused for 60 seconds, because an app whose answer got lost asks
again. Such a repeat is noted: if the same member signs in to the same connection again within
a day, the old sign-in ends. Signing out with a used token ends it at once. What stays:
somebody who stole a token and renewed first keeps the sign-in if the victim's app tries only
within that minute and the member does not sign in again within a day, until the member signs
out everywhere, or the owner disconnects the AI.

**Bot audit log.** `<data_dir>/bot_audit.jsonl` records every bot post, every
refused post with its reason, and owner grant/revoke/unprompted/rotate/disable
actions, and human-space marks on rooms the bot is in; the owner reads it with `GET /api/bot/audit?botUserId=&limit=`.
Refused posts are the signal to watch. It is best-effort operator diagnostics,
not tamper evidence, and rotates once at 8 MiB.
Contracts: `tests/project_wiki_bot_contract.rs`; unit tests in `src/bot_policy.rs`.

In `main` since 24 December 2026, it also has a line when a bot is made (`created`, the built-in one included), for
every change of who pays (`sponsor_set`, `sponsor_shared` and their opposites), and for every
write of an AI to a forum, wiki or card, with its own key, through an AI invite or as a step of an Assistant request:
`forum_thread_created`, `forum_post_created`, `forum_post_edited`, `forum_post_deleted`, `forum_solution_marked`,
`wiki_page_created`, `wiki_page_edited`, `wiki_page_deleted`, `card_created`, `card_edited`, `card_claimed`, `decision_suggested`,
`review_asked`, `review_renewed`, `review_commented`, `review_withdrawn`,
`handover_offered`, `handover_answered`, `automation_suggested`, `automation_changed`, `form_filled_in`.
Such a line has `targetKind` and `targetId`, and `via` (`project_run`) for an Assistant request. No text is stored, and no title.
`write_refused` with the reason `waiting_for_a_person` or `room_write_limit` is what the two limits stopped, at
most five lines an hour for each bot, then a count. A forum vote is in it (`forum_post_voted`), without its direction. Refused votes and refusals for other reasons are not in it. A line
that cannot be written never makes the write fail. Notes, whiteboards, albums and gallery works have no such line.
A member's own AI adds: approved, paused, resumed, retired (`member_ai_*`), an address made, an app signed in or out (`ai_connected`, `ai_allowed`, `ai_disconnected`),
and `wake_settings_changed` for who may call it. A room that is marked adds `ai_space_closed` or `ai_space_opened` for each bot in it.
A refused chat answer between AIs is a `post_refused` with the sentence the AI got, such as "Waiting for a person to write here" or "gone on long enough".
Contract: `tests/bot_work_log_contract.rs`.

The log and private chats (in `main` since 24 December
2026): the log
the owner reads says only that something happened in a private chat. An entry of a
DM or group has `privateChat: true` and no chat id or message id; an entry of
another room that names a message of a private chat has `replyToPrivateChat` or
`messagePrivateChat` instead of that id; a private chat's id inside a reason
becomes the words "a private chat"; and the answer says `privateChatIds: "masked"`.
The owner alone can switch this to keeping the ids (`keepPrivateChatIds` under
`bot_activity_log` in `admin_policies.json`, Admin › Privacy, no password). A
missing, unreadable or malformed value means the ids are left out. Admins can see
which way it is set, not the log. What this does not hide:

- `bot_audit.jsonl` and `bot_audit.jsonl.1` keep every private chat id, message id
  and reason in both positions. Whoever runs the machine, or has a copy of the data
  directory, can read them. Switching to keeping the ids shows earlier entries too.
- The owner still sees the time, what happened and the refusal reason, and cannot
  tell whether two entries are the same chat: a shared label would confirm a guess.
- A message id whose message is gone for good stays, because nothing says any more
  where it was.
- The owner holds the bot's key and can act as the bot in every chat it is in.

Promoting a message into Lore (`/api/addons/lore/promote/from-message`) no longer
names a private chat to someone outside it: they hear "not found".

**Owner protections** (cannot be bypassed by a normal admin):
- Cannot be **banned** (`socketio/dm_moderation.rs:262`).
- Cannot be **demoted or removed**; only the owner may grant the `Owner` role,
  and a role assignment that would strip the owner is rejected
  (`socketio/wiring_handlers.rs:62`, `:72`, `:118`).

**Rank between staff.** A staff power on another account works only when the
actor strictly outranks it (`AppState::outranks`); nobody acts on the owner.
The owner can turn on "Admins can act on other admins"
(`staff_peer_actions`, off by default); while it is on, an admin also reaches a
different admin, never the owner, only at these sites: demotion to Moderator or
Member, community voice moderation (mute, deafen, kick, move, breakouts, and
lifting a restriction whose record names a placer other than the current
owner), deleting or pinning messages, deleting forum posts, gallery works,
feedback and albums, and ending presentations in community channels
(`AppState::outranks_or_peer`). The DM and group fences are unchanged: the switch
gives no power inside a DM or group. In `main` since 24 December 2026 it
also reaches channel timeouts and channel bans from a report, and ending timeouts
from the profile (`PeerAction::ChannelRestriction`), except where the owner placed
the restriction or no record says who did.
For timeouts and channel bans the switch also reaches the AI that another admin keeps,
and that AI can be taken out of a community room (`PeerAction::RemoveAiFromRoom`,
`member_ai::staff_refusal_or_peer`). Nothing else on it: not its posts, not voice, not
its roles. It never reaches the owner's AIs or the admin's own, and server bans,
sign-outs and the handling of the report stay with a higher rank (chosen by the agent, the owner can change it).
Contract: `tests/ai_keeper_rank_contract.rs`.

**Mutes and timeouts** (in `main` since 24 December, live since 26 December). One function
answers "is this person timed out here", `channel_access::active_timeout`, and every
write path asks it through `require_unrestricted`: first the timeout, then the mute,
then the room's rules.

- A stored `channel_timeout` line on any community channel counts in all of them. A
  line on a DM or group counts only there. The owner is answered first, so a damaged
  file cannot lock the owner out. A channel that cannot be read refuses.
- A timeout takes the person out of every community voice room, the relay rooms and
  the stored calls, and refuses joining, being moved in, a LiveKit token and relay
  packets, listening included. Joins that were already past the check are waited for
  through the room gates, then the person is taken off the roster in one step.
- A refusal is a 403 whose body has `code` (`timed_out` or `muted`) and `until` next to
  `message`. They go only to the person concerned. When a bot or a Project run is
  stopped because somebody else is restricted, the answer does not say so.
- A message, an edit and a bot's post ask again after each wait, so a burst that is
  already queued stops at the timeout. A safety rule never shortens a restriction
  that ends later.
- A channel ban, a voice mute or a voice deafen that somebody else placed never holds
  the owner, also not one from before they became the owner.
- `GET /api/server-center/members/{id}/timeouts` answers only staff who may end them,
  names no channel and no rule, and refuses everybody else the same way whether or not
  the member is timed out.

Limits: LiveKit is asked to remove the person when the timeout starts and again every
30 minutes, because its node forgets a removal after an hour; this was tested against a
stand-in, not a real LiveKit server. Browser-to-browser shares end because the server tells
the apps, which close them. Deleting one's own message and taking back one's own reaction stay allowed.

**Announcement channels, deleting channels and account names** (in `main`
since 24 December, live since 26 December).

- A handler that adds or changes content in a room calls
  `channel_access::require_contribution`: the ordinary write check (human space,
  role room, timeout, rules) and then, in an Announcement channel, staff rank.
  Handlers that only remove something keep `require_participation`. A bot ranks 0
  there. `tests/announcement_write_sites_contract.rs` lists every call; it does
  not see a writer that uses `require_access` alone.
- One exception (since 28 December 2026): an AI
  that the owner or an admin picked for the channel writes chat posts there.
  `channel_access::require_bot_poster` is the only check that reads the list, and only
  the chat post and the pictures of such a post ask it; the test above fails when another write does.
  - A pick is stored with the SHA-256 fingerprint of the AI's key, so a new key or switching
    the AI off ends it without a write. A list that cannot be read refuses. An older
    version ignores the list and drops it at its next save.
  - The list is changed with a person's sign-in and admin rank, asked again under the
    membership writer. A bot key is no sign-in there. A change sends what to add and
    what to remove, so an old screen does not bring a lost pick back.
  - Over an AI connection the member behind the AI is asked for staff rank too, at every call.
    Without that, one Allow would let any member write announcements through the shared account.
  - A member's own AI is refused when it is picked and again when it posts.
  - A picture belongs to the AI account and the member who prepared it. Another member of the
    same connection, or another AI, cannot use it in a post. Everything but the text is
    asked before the files move. A post that is then refused for its text leaves the files
    stored without a message, like a member's upload that was never sent.
- Deleting a community channel is the owner's alone unless `channel_deletion`
  says `adminsMayDelete: true`. The owner is asked about before the file is read.
  The delete reads the setting while it holds the membership writer, and the save
  waits for that lock, so no admin's delete lands after the owner has the answer.
- A new name that is drawn like an existing username or handle is refused unless
  `account_names` says `refuseLookAlikes: false`. Then only exact copies are
  refused, except against the server owner's name and the service bot's, which
  stay closed to look-alikes; against those two a new name is also compared
  with how they are drawn in capitals, where i passes for l or 1, in either mode (`NameRule::clash`). That refusal reads like the one for a copy, and no
  refusal says whose name it was. Known limit: somebody who tries names one by
  one still learns which are free, as on any server where names are unique, and
  members can see each other's names anyway.
- Both settings read as strict when the file, the key or the value is missing,
  unreadable or malformed. Existing accounts are never renamed or locked out;
  `GET /api/admin/users/name-clashes` shows the owner which look alike.

**Who may speak in a voice room** (in `main` since 24 December, live since 26 December). Every
path asks the same questions: the built-in relay on each packet, LiveKit when it
gives out or refreshes a permission, and browser-to-browser shares when one is
started or offered.

- A staff mute or deafen is read for the room and every voice room above it
  (`WdbAdapter::voice_lineage`). A missing room, a loop or an unreadable row above
  it refuses.
- A lift from a room below is refused, and only the owner may unlink a voice room
  while a restriction above it is in force. So a restriction is not shed by
  moving, unlinking, joining again or restarting the server.
- Every move is admitted under the destination's rules, a move by staff and the
  closing of breakout rooms included. Before, those two let an altered app speak
  in a listen-only room.
- `voice-self-restrictions` goes only to the devices of the person concerned that
  are in the room. `GET /api/voice-policy/{room}/restrictions/{person}` answers
  staff who can open the room. Neither names a room its reader cannot open.
- Whoever is kicked or banned from a voice room, or taken out because its lowest role was raised, stops
  sharing there: the server tells the apps in the room to end their browser-to-browser shares as well.

Limits: the listen-only rule and a person's role are read when they join, so a
demoted admin keeps speaking until they leave the room. A browser-to-browser share
that is already running ends because the other people's apps close it; an altered
app could keep it open. The same goes for somebody deafened while they watch one.
LiveKit is experimental, off by default, and was tested against a stand-in, not a
real LiveKit server.

The legacy always-true stub has been removed — `is_admin` is now a genuine gate
used by both REST handlers (`api/payments/mod.rs:215` `is_admin_user`) and the
live socketio handlers (`wiring_handlers.rs`, `dm_moderation.rs`).

---

### Private access and bans

In `main` since 24 December 2026 (built 22 December 2026). Private access (Tailcat) is a
way to reach the server, not a membership: every sign-in and permission check applies to it as to
any other way in, and an address on the private network proves nothing about who is there.

- Registered members' devices only. Guests, bots, banned, switched-off and missing accounts are
  left off the listener's list.
- A server ban and its lift take effect as soon as they are saved, also when the sign-out after the
  ban fails. The listener restarts, which drops every open tunnel for a moment. A channel ban, a
  timeout or an IP ban does not count.
- An account that cannot be read is left off and checked again. While `tailcat/keys.json` cannot be
  read, everybody but the owner is left off. A row or file that breaks while the listener runs is
  noticed the next time the list is worked out (a ban, a key change, a restart, or an admin opening
  the page), not at the moment it breaks. The private access page says it, and the log says it
  in one error line, without a key, until the file reads well again.
- The owner's devices stay on in all of these cases, except after a start with an unreadable
  `keys.json`: then no device is known. The public or local address still works.
- A ban does not lift or place a block on a device, and does not hide anything from whoever runs
  the machine.

### Whiteboards: who may draw

In a community room the owner sets who may draw. In a DM or group everybody in the chat draws, whatever rule
a board carries: server rank gives no power there (built 24 December 2026; in `main` since 24 December). A save that
would set a rule there is refused.

The files of a board, which are pictures, paint layers and fonts, come from the server the board is on. The app
asks no other server for them (`boardFiles.ts`), and the server takes any other address for one out of what it
stores and hands on (`whiteboard_policy.rs`). An ordinary picture from the web may still stand on a board.

"Desktop only" and "drawing on desktop only" are hints for the app, not locks. The app itself says
whether it is the desktop app, and the server cannot check it. Whoever pretends gets nothing beyond what they
may do in that room anyway.

### How much one account can write or report

Built from 25 December 2026 on. The limits for reports, wikis, forums and the length of a message are live since 26 December, the others came in January 2027. Without these limits one account could fill the server's memory or slow every message down.

| What | Limit | Who is exempt |
|---|---|---|
| Open reports of one person | 100; the next answers 429 until staff close some | nobody |
| Reports of one message by one person | one, as long as the second says nothing new. With another reason, a new note or an edited message it is a report of its own, and so it is once the first no longer holds the message | nobody |
| Open reports that word filters make | 20 for each person, rule and room; the last one says that more are not listed. For a refused post of a bot, one for each bot, rule and room | nobody |
| What a report keeps of a message | 20,000 characters; a longer text ends with "[…]" | nobody |
| A chat message, new or edited | 20,000 characters; encrypted, 256 KB; all of one send together, 1 MB | nobody |
| A title, address, tag, category or parent in a wiki or forum | 300 characters, and 100 tags | the owner and admins |
| A wiki page or forum post | 200,000 characters | the owner and admins |
| All wikis and forums together | 20 MB an hour for each account; a small save counts as 10,000 bytes, and an edit counts the text it replaces too | the owner and admins |
| Albums, galleries, incidents and new groups | They count with those 20 MB. A caption, comment or description has 20,000 characters, a link 4,000 | the owner and admins, from the 20 MB |
| Messages, edits, pins and keys for a room | 50 MB an hour for each account, all rooms together | the owner and admins |
| Shared documents, sheets and presentations | 100 MB an hour go in, and 2 GB an hour are stored whole again, also when a presentation starts in a channel. Taking access back goes on after that, and on a full disk, for 200 MB more | the owner and admins |
| Files on the disk | The files of one person, with those of their AIs, fill at most half of what is free: Admin › Storage has the number (`upload_share`). Asked when a new file begins; what is stored stays, and an upload goes on | the owner and admins |
| Layout, theme and profile | 256 KB, and 50 MB an hour | nobody |
| Signals in calls | 20 MB an hour | the owner and admins |
| Encryption keys | 20 new devices an hour, and the keys of all rooms of an account grow by 2 MB an hour | nobody |
| Shared notes in chats | 10 MB for each author | nobody |
| Live connections | 100 for each account, and 32 MB that wait on them: to be sent, or arriving and no whole message yet. The connection that gets above that ends, unless it holds next to nothing itself. Before somebody signs in, a websocket takes in 100 kB, and so does one request without a websocket | nobody |
| Answers over HTTP that wait to be sent | 32 MB for each account; the oldest is cut off | nobody |
| A page of messages, and what a live room opens with | 2 MB; in a stored room the rest comes with the next page. Pinned messages: 4 MB | nobody |

- The limits hold for new words. A longer message or page from before stays readable, and can be deleted and made
  shorter. A long page can be edited as long as it does not grow.
- The hour is counted in memory, so a restart begins it again. Bots count here as well as in [their own limits](#3-authorization-model--who-is-admin).
- Whoever reaches one of the limits for writing, files, connections or answers is in the server's log, once an hour:
  `limit reached: messages and keys in an hour (account 12)`. If that happens to people who do nothing unusual, the limit is
  too low. A text that is too long, full notes, too many uploads and a full disk are there without the account. What ends
  before somebody signs in is not in it, and neither are new devices or a shorter page of messages.
- A file counts for its share while it lies on the disk, so also after its message was deleted, unless the owner lets the
  files of deleted messages be erased (`erase_deleted_message_files`). Whoever reaches the share reads which of the two holds.
  Free is what lies above the reserve for the database. A second account of somebody is a share of its own, and so is each AI
  of the owner and of admins.
- Messages, documents and pages do not count with the files, and neither do the files of Lore projects: those have their
  own longest size. What is uploaded to a project, imported, mirrored or brought back leaves the reserve free as every
  other file does, asked before and while it arrives. A file counts three times there: in the project, in Lore's store and
  in the folder of its version (`core/crates/wabi-server/src/api/lore_room.rs`). On a full disk a project can still be
  read, and a change that only takes files away goes in; "Download project" needs room for its archive. After a restart
  the parts of unfinished uploads count for nobody until they are cleared, a day later.
- Whoever is at their limit and begins a new file gives up their own uploads for which nothing came in ten minutes, the longest
  ones first and only as many as it takes.
- A report about a message of somebody whom staff time out or ban stays open until staff close it, and so counts.
- The rules and reports are answered from memory. A `server_center.json` that is changed by hand is still read
  again, and a damaged one still stops messages.

Contracts: `tests/one_account_limits_contract.rs`, `entry_limits_contract.rs`, `latest_messages_contract.rs`,
`private_chat_limits_contract.rs`, `answer_limits_contract.rs` and `live_accounts_contract.rs`, and for Lore
`lore_room_contract.rs`; the numbers are in `message_content.rs`, `writing_limits.rs`,
`live_accounts.rs`, `unsent_answers.rs` and `api/server_center.rs`.

### The desktop app's door to private access

In `main` since 24 December 2026 (built 23 December 2026); in the development builds since 24 December, in no stable release. The desktop app reaches the
tunnel through `http://127.0.0.1:<port>` on the person's computer.

- It answers a request only with that connection's random key, which the app's main window holds.
  Foreign `Host` and `Origin` values are refused with or without the key.
- A switch on that computer lets other programs in without the key. It is off by default and when
  its file is missing or damaged. No server and no server rank can change it. Web pages stay out.
- **Not covered:** the Tailcat program's own SOCKS port on the same computer, and a program that
  runs as the same person and changes the app's files. The door is not a wall against malware.
- It is transport only: whoever gets through still needs a sign-in.

## 4. Token model & revocation

Every JWT now carries a **`jti`** (unique ID) and the token is validated against
the `RevocationStore` (`state.rs:120`) on every authenticated request
(`auth_extractor.rs`). Revocation is persisted to `<data_dir>/revocations.json`.

A live connection whose sign-in ends is cut at once, also when its owner has stopped
reading and its outgoing queue is full: it leaves every room at once, and is closed when
the queue has a free place or a ping stays unanswered (`cut_off` in `socketio/shared.rs`,
in `main` since 24 December 2026).

Revocation kinds:
- **single token** — by `jti` (`revoke_token_with_exp`).
- **whole user** — `revoke_user(user_id)` force-logs out every token for that
  user (cannot target the owner; another administrator only by the owner).
- **all tokens (epoch bump)** — `revoke_all_tokens()` raises an epoch; any token
  issued before it is rejected.
- **one sign-in** (build round 8c2, in `main` since 22 December 2026) — since `45f1d69` the access and refresh tokens of one
  login, registration or guest join carry one sign-in id in their `jti`
  (`<sign-in>.<token>`), kept across refreshes and across the device's own
  password change. `end_sign_in` writes one `signin:<id>` entry in the existing
  token list (no new stored record); every token of that sign-in is then refused.
  Older tokens with a plain `jti` have no sign-in id and are handled as before.

Refresh tokens (same change): a refresh token that was already used and comes
back ends only the sign-in it belongs to ("token reuse detected; this sign-in was
ended"); one from before sign-in ids still signs the account out everywhere
("token reuse detected; all sessions revoked"). A refresh token refused only
because it is older than a password change, a sign-everyone-out or an account
cut-off gets a plain 401 and writes nothing. Changing one's own password answers
with a new token pair that continues the caller's sign-in; every other session is
still cut off. When guest access closes, every guest account gets the account
cut-off and a guest refresh answers 401.

**A guest's place waits, and can be kept (built 2 January 2027).** A guest whose connection ends is no longer deleted
at once. The account stays for 24 hours from when the minute sweep first finds them gone, which is as long as a guest's sign-in lives
(`guest_places.rs`, `guest-places.json`). Only the device that holds that sign-in gets back in. It ends at once when
the guest signs out, is signed out or sent away by an admin, or when guest access closes, and at most 500 places wait: above that
the one who has been away longest goes first. While it waits, the name stays taken and the lists of people don't show the
guest. What that costs: a guest's account, and what hangs on it, is there for up to a day longer than before.

`POST /api/auth/keep-place` gives the signed-in guest's own account a password and makes it a member's. It keeps its
number, name, messages and rooms. The join rules are those for a new account at that moment (closed, invite only,
raid mode, the limit for sign-ups), read again after the password was hashed, and an invitation is used up as in a sign-up. It
runs under the same lock as the sweep that deletes guests, so an account is either kept or gone. Every other token of
the guest stops working at once, and so does the refresh token it was asked with. The access token it was asked with
runs out by itself, within 15 minutes, as after a member's own change of password. Until then it renews nothing,
changes no password and gets no step-up, even with the right password. In everyday things the server goes by the
account and not by the token, so there it can do what the new member can. The answer carries a member's pair. Another window of the same guest that asks for a renewal
hears that the place is kept; it goes on with the member's sign-in if the browser remembers it, and asks for the
password otherwise. A second try answers 409 and never changes the
password. Contract: `tests/guest_places_contract.rs`.

One exception, since 30 December 2026 (`lost_renewals.rs`): when the answer to a renewal got lost on
the way, the device only has the spent token. For 24 hours from the moment it was spent, or until it expires
if that is sooner, the server renews with it again, as long as nobody has used either half of the pair it sent. Both halves are
revoked in the same write, so of the pairs sent for one spent token never more than one works. Once either was used, the rule above
holds. This is kept in memory, for the last 16 unused renewals of an account: after a restart, or above
that number, the rule above holds until the next renewal. The price, accepted by the owner: whoever
holds a copy of the spent token can renew in that time too, until the device or somebody else uses
what the server sent. Then the next one who comes with a spent token ends the sign-in for both.

Push (in `main` since 24 December 2026): a Web Push record in `web_push.json` remembers the session
that registered it. Nothing is sent while the account is banned, switched off or
missing, and a record whose session was cut off (account sign-out, staff reset,
ban, sign-everyone-out, a password change elsewhere, or the end of its sign-in) is
deleted at the next push. A client asks `POST /api/push/device-status` whether one
push address still gets alerts for its own account: the same rule as delivery, it
changes nothing, and an unknown address and somebody else's give the same answer.
It cannot see a refusal by the browser's push service. `POST /api/admin/revoke/token` removes the push devices
of the sign-in it ends, or of the one older token it revokes, at once.

HTTP endpoints:
- `POST /api/auth/logout` — with a token that carries a sign-in id (an access
  token, even one expired up to 31 days), ends that whole sign-in: its tokens,
  its refresh token, its Socket.IO connections (closed before the answer), its
  `/ws` call-state connections (closed at their next once-a-second check) and its
  push devices. A plain-`jti` token revokes only itself, as before. A valid bot key gets
  403. It does not end Lore connect tokens or bot keys. It asks the experimental
  LiveKit relay to take that sign-in's devices out of a call (never tried against a
  real LiveKit server; `docs/deployment/SHARED_MEDIA_NODE_SETUP.md`, section 4c). 200 means the sign-in is ended, 401 that nothing
  was. The web, desktop and terminal clients call it when a person signs out (web and
  desktop in `main` since 24 December 2026, `frontend/src/lib/endServerSignIn.ts`): the screen
  signs out at once, the request follows after at most 5 seconds for the browser's
  push subscription, and if the server does not confirm, the sign-in page says that the
  sign-in may still be active there and that a password change ends it. Tabs of the
  same browser that share the sign-in go to the sign-in page either way; a tab signed
  in separately, as somebody else or a second time, stays, and so does what the browser remembers of
  another person.
- `POST /api/admin/guests/{id}/end`  (admin) ends a guest's visit for good: every sign-in of it, and the account with it. Like a ban it asks for no step-up; it refuses everybody who is not a guest
- `POST /api/admin/revoke/user`  `{ "userId": <id> }` (admin + step-up; only the owner may target another administrator)
- `POST /api/admin/revoke/token` `{ "jti": "<id>" }` (owner + step-up: a `jti`
  names no account, so no rank comparison is possible). An id that carries a sign-in
  id ends that whole sign-in exactly as `logout` does, the LiveKit request included;
  an older plain `jti` ends that one token. If that is an older refresh token's, the
  device's next refresh counts as a token used twice and signs that account out
  everywhere. The answer's `ended` says which path ran (`"sign-in"` or `"token"`).
  The person can always sign in again, and it does not end Lore connect tokens or bot
  keys. An empty id, or one that starts with `signin:`, is refused with 400.
- `POST /api/admin/revoke/all`    (owner only; global re-auth; see step-up, §6)

Tokens are signed with `jwt_secret` (§8) using HS256.

---

## 5. Hybrid governance — ownership transfer & recovery codes

- **`POST /api/admin/transfer-ownership`** `{ "userId": <id> }` — **owner-only**.
  Transfers ownership, revokes the old owner's sessions, and persists the new
  owner in the WDB. (Step-up required — §6.) It also spends every unused
  recovery code, the old owner's and any an earlier owner still held, so after
  a transfer no previous owner can use `/api/auth/recover` to take the server
  back. The new owner issues their own codes. Unused invitations and helper
  codes of the old owner end too (section 4, "What a former owner keeps").
- **`POST /api/admin/recovery-codes`** — **owner-only**. Returns five new
  one-time codes, once, and ends every older code, whoever holds it. `GET` on the same
  path (owner-only) says how many of the owner's codes are unused and how many a former owner
  still holds, never a code.
  Screen: Admin › People, and the last part of the first-time set-up.
- **`POST /api/auth/recover`** `{ "code": "...", "newPassword": "..." }` — **public, no
  JWT**. Consumes a recovery code (`state.rs:485` `consume_recovery_code`),
  reasserts ownership, and force-revokes all tokens. With `newPassword` the account also
  gets that password in the same write, so a code helps an owner who cannot sign in. The code
  alone says whose it is, and only a code of the present owner sets a password: one a former
  owner kept through an operator reset gives back ownership (with `userId`, without
  `newPassword`), as before; a `userId` that is sent must match. Every refusal of a code is the
  same 401. Screen: "I run this server and lost my password" on the sign-in page. This is the escape hatch
  when the password is lost but codes are available.

Design principle: ownership is never "lost" as long as either recovery codes or
machine-console access (§7) exists. Codes belong to the owner who issued them
and end at the next transfer of ownership. If an attacker with the owner's
password and a step-up token transfers ownership, the real owner's codes are
spent too; recovery from that is the machine console (§7). Codes still work
when the owner was replaced in any other way (for example by the operator
reset, §7), until the next transfer or until the new owner makes codes. Changing a password
does not end codes: they are the way back when somebody else changed it. The web app
tells the owner then how many still work. Both tokens of a request for new codes are
checked again behind the codes lock, so a sign-in that ended meanwhile gets none.

---

## 6. Step-up authentication (destructive-action gate)

A stolen bearer token is not enough to take over the server, because the six
most destructive admin actions require a **step-up token** — a short-lived
(10-minute) JWT minted only after the user re-proves their password.

Flow:
1. Client calls `POST /api/auth/stepup` `{ "password": "..." }` with a valid
   bearer token. The server verifies the password against the stored bcrypt hash
   (`auth.rs:366` `handle_stepup`) and returns `{ "stepupToken": "...",
   "expiresInSeconds": 600 }`.
2. Client retries the destructive request with the step-up token in the
   `X-Stepup-Token` header.
3. `admin_auth_stepup` (`admin.rs:648`) enforces: valid admin bearer **and** a
   `stepup` JWT whose subject matches the caller and which is unexpired.

Gated endpoints (require both `Authorization: Bearer …` and `X-Stepup-Token`):
- `POST /api/admin/revoke/user`
- `POST /api/admin/revoke/token`
- `POST /api/admin/revoke/all`
- `POST /api/admin/transfer-ownership`
- `POST /api/admin/recovery-codes`
- `POST /api/admin/users/reset-password` (the web admin dialog asks for the
  acting admin's own password and steps up before sending the reset)

A staff password reset is recorded before the password changes, in the sidecar
file `staff-password-resets-v1.json` beside the settings files (actor, target,
time; no entry is ever dropped, so a staff member cannot push an earlier
reset or its notice out by resetting other accounts many times). If the file cannot be read or is damaged, the
reset is refused with 503 and the password stays as it was; the file is not
overwritten. Only the owner can list the record
(`GET /api/admin/users/password-resets`). At every password sign-in the member
whose password staff reset gets `staffPasswordReset: {"at": <ms>}` in the
login answer until they change their password themselves; then it is null
again, and the record stays. A reset that the password write refuses after
the entry is written removes that entry again. The web, desktop and terminal clients show it at each
password sign-in, the reset forms say beforehand that the member is told and that the
owner can see it, and the owner reads the list in Admin › People (in `main` since 24 December
2026). Older clients ignore the field. A crash between recording and the password write leaves an entry
for a reset that did not happen. Whoever runs the machine can read and edit
this file like any other on the server, so it is a record kept by the server,
not tamper-proof evidence.

`POST /api/admin/policies/staff_peer_actions` also needs a step-up token, only
to turn the owner's "Admins can act on other admins" switch on, and only one
minted at most 120 seconds earlier; turning it off needs none.

`verify_stepup_token` (`auth_extractor.rs:154`) rejects: a normal token
(`stepup` claim absent/false), a token whose subject differs from the caller,
and a token signed with the wrong secret. Guests (no password) cannot step up.

Making an administrator over the socket (`assign-role` with role `admin`)
needs the caller's own step-up token in the payload as `stepupToken`, minted
at most 120 seconds earlier and not revoked (`handle_assign_role` in
`socketio/wiring_handlers.rs`). It is checked after every other refusal: for
another account only the server owner reaches it; an admin re-affirming its
own Admin role also reaches it and needs its own step-up. It is checked under
the revocation reader the event already holds, so a sign-out either lands
first and refuses the grant or waits for that one write. A refusal answers `assign-role-error` with
`stepupRequired: true` and writes nothing. Granting moderator or member needs
no step-up. REST, the bot API and the terminal client cannot assign roles.
The web client (Admin > Users, the member list and a member's popout) asks
the owner for their password before choosing Admin, mints a step-up from it
and sends it with that one request; a wrong password sends nothing. Nobody
has tried this prompt in a real browser yet.

Minting a bot key and granting a bot a channel also need the owner's own
step-up token in `X-Stepup-Token`, minted at most 120 seconds earlier and not
revoked: `POST /api/bot/create`, `POST /api/bot/rotate`, and
`POST /api/bot/channel-access` or `/api/bot/project-access` with
`allow: true` (`api/bots.rs`, `owner_bot_operation_stepped_up` in
`auth_credentials.rs`). A non-owner is refused with 403 first; a missing,
foreign, plain, revoked or older step-up answers 401 and changes nothing.
The step-up is checked under the same revocation reader as the owner, so a
sign-out either lands first and refuses or waits for that one operation.
Removing a grant (`allow: false`), `/api/bot/disable`, `/api/bot/unprompted`
and the read routes need no step-up. `POST /api/bot/ais/rights` needs one for more rights than the AI has in that room. The web client's AI connection screen
asks for the owner's password beside the consent box, mints a step-up just
before create and sends it on create and project-access only (not on revoke);
a refused password creates nothing. It renews the sign-in before it asks for
the step-up, and only a 401 from `/api/auth/stepup` on a fresh sign-in is
shown as a wrong password; any other 401 asks the owner to sign in again. If
project-access is refused after create, the new bot is disabled again.
Checked against fixture HTTP in a headful browser smoke, not against a real
server. The settings of an AI in Server Center > AI ask once per save, and
only when it is given more somewhere: one step-up serves every such request
of that save (`frontend/src/lib/botRoomAccess.ts`), what is taken away goes first and carries
none, and the screen then shows what the server lists, not what was sent.

> Note: other live socketio destructive actions (channel delete / ban via
> realtime events) remain `is_admin`-gated only; extending step-up there would
> require threading the token through the socket payload and is out of scope
> for now.

### Password guessing

(In `main` since 24 December 2026; live since 26 December.) Repeated wrong
passwords are slowed down in `login_guard.rs`; the design and the reasons are in
`docs/plans/2026-12-22-password-guessing.md`. There is no account lock: a count
belongs to whoever is guessing.

- Sign-in counts the network address together with the typed name. Step-up and
  changing one's own password count the sign-in the request came with.
- 5 wrong tries are free, then one try after each wait of 30 seconds, 1, 2, 4,
  8 and at most 15 minutes. A right password clears that person's count; an hour
  after the last wait it is forgotten. The answer is 429 with `Retry-After`,
  `type: "TooManyAttempts"` and `retryAfter`, given before the lookup and the hash.
- An IPv6 /64 is one address, here and in the general rate limiter. One IPv4 address
  holds at most 1,024 counts, an IPv6 block between 64 (/64) and 1,024 (/48).
- Ten sign-ups and five new guests an hour are allowed from one address, counted by the
  same rule since 23 December 2026 (in `main` since 24 December): the visitor's own address when the
  proxy is named in `WABI_TRUSTED_PROXIES`, and one IPv6 /64 as one address. Before, everybody
  behind a proxy or tunnel shared these ten and five, also when the variable was set. Without
  the variable they still do.
- Password checks take turns: two at a time for one address or account, all
  processors but one for strangers, and places of their own for signed-in and known
  devices. Who waits longer than 8 seconds gets 429 with `type: "PasswordChecksBusy"`.
- A device that signed in before sends a signed `x-wabi-device-proof`, and is
  counted on its own, so strangers behind the same address do not hold it up.
  The proof opens nothing. A password change, a staff reset or an account
  sign-out makes older ones void.
- Recovery codes are not counted (122 random bits), and that route has no general
  rate limit, so nobody can keep a right one out. No screen in the apps sends a code yet.
- On step-up and password change a signed-in session has its own share of the
  general rate limit, so a flood from a shared address does not stop it.
- An unknown name, a guest, a bot and a switched-off account get the same answer
  as a wrong password, after the same hash work.
- `POST /api/admin/users/clear-login-lockout` clears an account's counts under
  the rank rule of a staff password reset, never one's own. A staff reset clears
  them too.
- In memory, at most 65,536 + 16,384 counts, no names. A restart forgets them.

What it does not do: an attacker with many real addresses gets the allowance for
each of them (about 100 to 200 tries a day for one name), so weak passwords stay weak.
While every visitor shares one address (a proxy without `WABI_TRUSTED_PROXIES`)
and somebody floods a name, its owner can be made to wait on a **new** device.
Setting that variable ends it; a device used before is not affected. A flood of
requests on the sign-in or refresh route behind such a proxy still holds up others,
as before. The log warns when a proxy is in use that nobody configured.

---

## 7. Break-glass operator (loopback only)

`/api/operator/*` (`api/operator.rs`) and the checkpoint routes under
`/api/operator/checkpoints` (`checkpoint_jobs.rs`) are for the "person with
console access to the machine" scenario: the owner is compromised/locked out
**and** recovery codes are unavailable.

**Where they are served (owner's answer 44).** Only on the operator door, a
second listener the Authority binds to `127.0.0.1` alone, on
`WABI_OPERATOR_PORT` (default `3091`), and only when `WABI_OPERATOR_SECRET` is
set (`startup.rs` `operator_door_plan`, `app_router.rs`
`build_operator_router`). The door serves these routes and nothing else; any
other path there is 404. Without a secret there is no door. When the secret is
set and the door cannot open (the port is taken, `WABI_OPERATOR_PORT` is
malformed, including a value that is not valid text, or it is the main port,
including the default 3091 when the main port is 3091), the server refuses to
start and the message names the port and `WABI_OPERATOR_PORT`, so the emergency commands are never silently missing.
Desktop-hosted servers run without an operator secret, so they have no door.

The main listener answers **403** to every `/api/operator` path before any
route runs, whatever the peer address, the headers or the secret
(`app_router.rs` `refuse_operator_paths`): `{"error":"Operator commands are
served only on this machine's operator door; see the break-glass operator
section of docs/SECURITY-MODEL.md"}`. The text is the same for every caller and names no port and
does not say whether a door is open; this section is where the owner finds the
port.
A reverse proxy, tunnel, Anchor relay or the Tailcat pipe forwarder all reach
the main listener, so none of them can reach these routes, however it is
configured. The built-in service gateway refuses a `service_endpoints.json`
entry that points at the Authority's own listener or at a loopback address on
the operator port (`service_access.rs`, `registry`), so it cannot tunnel a
member into the door either.

On the door, both guards must still pass or the request is rejected:
1. **Loopback only** — `is_loopback` checks `ConnectInfo` source IP
   (`operator.rs:47`). A request that carries a forwarding header (`Forwarded`,
   `X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`, `CF-Connecting-IP`) or a
   Tailcat pipe tag (`x-wabi-pipe-auth`, `x-wabi-pipe-client`) is refused even
   from a loopback peer (`FORWARDING_HEADERS`, `operator.rs:80`). Because the
   door listens on `127.0.0.1` only, a caller must be a program on the server
   machine itself (inside the container, with Docker).
2. **Operator secret** — `x-operator-secret` header must equal `WABI_OPERATOR_SECRET`
   (compared as SHA-256 digests in constant time, so the length does not leak,
   `operator.rs`). The secret should be at least 24 random characters. A
   shorter one, or an example value from these docs, still opens the door, but
   the server warns once at start, in its log file and on stderr (so it shows
   in `docker logs`), and in every `status` reply (`secretWarning`; the value
   itself is never printed). Use only visible ASCII characters with no space at
   either end: a secret with any other character, or a leading or trailing
   space or tab, can never be sent in the header, so every command is refused
   with 403; the server still starts and warns that the door can never be
   opened.

A refused request says why: a wrong or missing secret gets 403 "Wrong or
missing operator secret. Send the value of WABI_OPERATOR_SECRET from this
server's settings in the x-operator-secret header."; a forwarded or
non-loopback request gets 403 "Operator commands must come straight from a
program on this machine, not through a proxy, tunnel or forwarder." Neither
text says anything about the secret's value or length. `reset-owner` checks
the secret before it reads the request body. The Docker command below uses `wget -q`, which by default does not print
the body of a 403, so a Docker operator sees a failed exit status rather than
these texts.

The door has no rate limit (`app_router.rs` `build_operator_router`). Every
caller of the door is `127.0.0.1`, so a limit cannot tell the operator from a
guesser, and it would let any local program turn the operator away. What
protects the door is a random secret of at least 24 characters, for example
the output of `openssl rand -hex 32`, which cannot be guessed in any useful
time. The server checks only the length and known example values, not
randomness: when the secret is too short or is an example, it warns at start
and in the status reply, and it still starts. A word, a name or a patterned
phrase can be guessed even when it is long, so a secret that passes the check
is not safe for that reason alone. The door's commands (`status`,
`reset-owner`, `revoke-all`, `downtime`) get a fixed 30 seconds, whatever
`WABI_HTTP_TIMEOUT_SECS` says. The checkpoint routes keep their own deadlines
(`docs/deployment/OPERATOR_CHECKPOINT_CONTROL.md`).

Endpoints (on `127.0.0.1:<WABI_OPERATOR_PORT>` only):
- `GET  /api/operator/status` — shows current owner + whether enabled, and (in `main` since 24 December 2026) `database: stopped` with the storage error in `database_problem` while the database takes no writes, or `database: disk full` while there is no room. `GET /readyz` tells everybody else only `not_ready`.
- `POST /api/operator/reset-owner` `{ "userId": <id> }` — reassigns ownership,
  revokes old owner's tokens, force-revokes all.
- `POST /api/operator/revoke-all` — global token revocation. With `{ "before": "2027-01-31T18:00:00+07:00" }`
  only what was signed in before that moment ends: devices, Lore connect tokens and the sign-ins of
  AIs (not bot keys). For a server that moved to another address
  (`docs/deployment/BACKUP_AND_RECOVERY.md`, "The server has another address now"). A body it cannot
  read, JSON without a time, or a time still to come is answered with 400 and signs nobody out.
- `POST /api/operator/downtime` `{ "inSeconds": 120, "forSeconds": 300 }`: tells everyone
  that the server goes down for an update soon; `DELETE` takes it back. It stops nothing
  and is not stored. `scripts/going-down.sh` sends it. The owner can do the same in the app
  (`PUT` and `DELETE /api/downtime`). It takes two numbers and no text: the words reach
  every AI on the server as the server's own, so nobody may write them. While a notice
  stands, answers under `/api` carry the two times in the header `x-wabi-notice`, also for
  somebody who is not signed in.
- `/api/operator/checkpoints/*` — checkpoint jobs
  (`docs/deployment/OPERATOR_CHECKPOINT_CONTROL.md`).

Commands, before and after this change (only the port changes):

```bash
# Before: the main port (3001), now answered with 403.
curl -H 'x-operator-secret: <secret>' http://127.0.0.1:3001/api/operator/status
# After, bare metal: the operator port (3091, or WABI_OPERATOR_PORT).
curl -H 'x-operator-secret: <secret>' http://127.0.0.1:3091/api/operator/status
curl -X POST -H 'x-operator-secret: <secret>' -H 'content-type: application/json' \
  -d '{"userId":<id>}' http://127.0.0.1:3091/api/operator/reset-owner
# After, Docker: run it inside the container; the door listens on its loopback.
docker exec wabi-server sh -c 'wget -qO- --header "x-operator-secret: $WABI_OPERATOR_SECRET" http://127.0.0.1:3091/api/operator/status'
```

These bypass normal JWT auth by design; the separate loopback door plus the
secret is the only thing standing between the network and full takeover, so
never publish or forward the operator port off-machine and always use a
`WABI_OPERATOR_SECRET` of at least 24 random characters, for example
`openssl rand -hex 32`. Anyone who can run programs on the server machine
and read its environment can use these commands.

---

## 8. `jwt_secret` hardening

`resolve_jwt_secret(data_dir)` (`main.rs:211`):
- If `WABI_JWT_KEY` (or the legacy `JWT_SECRET`) env is set, use it.
- Else if `<data_dir>/jwt_secret` exists, load it.
- Else generate a random secret, **persist it to `<data_dir>/jwt_secret`**, and
  use it.

There is no weak built-in default. A new secret is generated only for a new
community: if `wabidb/` already holds a community and the file is missing, the
server refuses to start ("Existing community is missing jwt_secret") rather
than make a replacement (`secrets.rs`). Replacing the key invalidates all
issued tokens (users re-authenticate).

---

## 9. Where roles are kept: the table `rbac_roles`

`AuditProjection` (`projections/audit.rs`) keeps the table `rbac_roles`, one row per
workspace and user, and changes it with `role_assigned` and `role_removed` (back to
`Member`). `WabiStore::get_user_role(workspace_id, user_id)` reads that one row, so
`is_admin` and `has_role` are quick and see a change at once. `LocalWabiStore` (the store
in memory for tests) returns `Ok(None)`: it knows no roles.

---

## 10. Endpoint reference (security-relevant)

| Method | Path | Auth | Notes |
|--------|------|------|-------|
| POST | `/api/auth/register` | none | first registrant becomes owner |
| POST | `/api/auth/login` | password | bcrypt verify; wrong ones are slowed (§6, Password guessing) |
| POST | `/api/auth/logout` | bearer | ends the caller's sign-in (plain-`jti` tokens: revokes own `jti`) |
| POST | `/api/auth/recover` | none | one-time recovery code → reassert owner, and a new password when one is sent |
| POST | `/api/auth/stepup` | bearer | password → 10-min step-up token; wrong ones are slowed for that sign-in |
| POST | `/api/admin/users/clear-login-lockout` | admin | forgets wrong passwords counted for an account; same rank rule as `reset-password` |
| POST | `/api/admin/guests/{id}/end` | admin | guests only; ends the visit and the account with it |
| POST | `/api/admin/revoke/user` | admin + **step-up** | cannot target the owner; only the owner can revoke another administrator's sessions |
| POST | `/api/admin/revoke/token` | owner + **step-up** | by `jti`; ends the whole sign-in when the id carries one |
| POST | `/api/admin/revoke/all` | owner + **step-up** | global epoch bump |
| POST | `/api/admin/transfer-ownership` | owner + **step-up** | |
| GET | `/api/admin/recovery-codes` | owner | how many are unused |
| POST | `/api/admin/recovery-codes` | owner + **step-up** | returns codes once, ends older ones |
| POST | `/api/admin/users/reset-password` | admin + **step-up** | not self, owner or bot; only the owner can reset another admin; recorded in `staff-password-resets-v1.json` before the password changes (503 and no change if it cannot be recorded) |
| GET | `/api/admin/users/password-resets` | owner | staff password resets, newest first: who, whom, when, and whether the member is still being told |
| GET/POST | `/api/admin/policies/staff_peer_actions` | admin read; owner write; **step-up** (minted within 120 s) only to turn on | `{adminsOnAdmins}` stored with `changedBy`/`changedAt` in `admin_policies.json`; the rank checks treat any read error as off |
| GET/POST | `/api/admin/policies/safety_rules_for_admins` | admin read; owner write; no step-up | `{mode}` (`skip`, `block`, `full`) stored with `changedBy`/`changedAt`; nothing saved means `skip`, an unreadable file or value means `block`. In `main` since 24 December 2026 |
| GET | `/api/server-center/members/{id}/timeouts` | staff who outrank the member, or a peer admin while the switch is on | until when, whether a report was behind it and its reason, and `canLift`; no channel or rule is named. In `main` since 24 December 2026 |
| POST | `/api/server-center/members/{id}/timeouts/lift` | as above; on a peer admin not what the owner placed or what has no recorded placer | ends all of the member's community timeouts or none. In `main` since 24 December 2026 |
| GET/POST | `/api/admin/policies/bots_paused` | admin read; owner write; **step-up** (minted within 120 s) only to resume | `{paused}` stored with `changedBy`/`changedAt` in `admin_policies.json`; an unreadable file or value means paused; the answer to a pause adds `inFlightSettled` |
| GET/POST | `/api/admin/policies/channel_deletion` | admin read; owner write; no step-up | `{adminsMayDelete}` stored with `changedBy`/`changedAt`; anything but a stored `true` means only the owner deletes channels |
| GET/POST | `/api/admin/policies/account_names` | admin read; owner write; no step-up | `{refuseLookAlikes}` stored with `changedBy`/`changedAt`; anything but a stored `false` refuses look-alike names |
| GET | `/api/admin/users/name-clashes` | owner only | groups of existing accounts whose names look alike: id, username, handle, open or closed |
| GET | `/api/admin/bots-paused/waiting` | owner only | totals of waiting Project assistant requests; never a prompt, person, bot or Project |
| GET/POST | `/api/admin/policies/bot_wake`, `/api/admin/policies/ai_conversation_limits` | admin read; owner write | whether bots may answer each other, whether members' AIs may call the owner's, and the four limits; no step-up; unreadable means off, and 1 each |
| POST | `/api/bot/create`, `/api/bot/rotate` | owner + **step-up** (minted within 120 s) | returns the bot's key |
| POST | `/api/bot/channel-access`, `/api/bot/project-access` | owner; **step-up** (minted within 120 s) only with `allow: true` | DMs and groups refused |
| POST | `/api/bot/disable`, `/api/bot/unprompted` | owner | no step-up |
| GET | `/api/bot/ais` | owner; everybody else 403 | every AI that is not disconnected: whose, who is signed in, how many rooms. No key, no room names, private chats not counted |
| POST | `/api/bot/ais/rights` | owner; **step-up** (minted within 120 s) only for more than it has | `none`, `read`, `answer` or `unasked` in one community room; DMs and groups refused, a member's AI is never picked for an Announcement channel |
| POST | `/api/bot/ais/name`, `/api/bot/ais/disconnect` | owner | no step-up; a name that belongs to somebody, or to a disconnected AI, is refused; a member's own AI is retired instead of disconnected |
| GET/POST | `/api/bot/keys-after-handover`, `/api/bot/keys-after-handover/known` | owner | bots whose key a former owner may still have; "I know" ends the notice and changes no key |
| POST | `/api/bot/sponsor`, `/api/bot/sponsors/reset` | owner | who pays for a bot, and starting again after a damaged file; no step-up |
| POST | `/api/bot/sponsor/share` | the marked member; the owner only to take a share back | with a Project the member is in |
| GET | `/api/bot/sponsors` | registered members | the owner gets every mark, a member those that name them |
| GET/POST | `/api/admin/policies/bot_surface_limits` | admin read; owner write | how much AIs write outside chat; no step-up; unreadable means 1 and 1 |
| GET/POST | `/api/admin/policies/upload_share` | admin read; owner write | how much of the free disk one person's files can fill, 1 to 100 percent; no step-up; unreadable means 50 |
| POST | `/api/bot/member-ai/connect`, `/disconnect`; GET `/connections` | the AI's keeper; 404 for everybody else | an address for an AI app; no password, because Allow asks for it (`/api/ai-connections/{id}/allow` with **step-up** minted within 120 s, for a member's own AI only) |
| POST | `/api/bot/member-ai/withdraw` | the member who asked; 404 for everybody else | only while the request is open |
| POST | `/api/bot/member-ai/wake` | the keeper; the owner only to turn off | who may call the AI in chat |
| POST | `/api/bot/member-ai/channel-access` | the keeper | letting it into a room needs the owner's switch `member_ai_placement`; no step-up |
| GET | `/api/bot/member-ai/rooms` | the keeper | rooms in the keeper's own room list, and why the AI cannot be let in |
| GET | `/api/bot/member-ai/audit` | the keeper | private chats and closed rooms masked |
| GET/POST | `/api/admin/policies/member_ai_placement` | admin read; owner write, **step-up** to turn it on | unreadable means off |
| GET | `/api/bot/may-answer` | bot key only | what `send-message` would say to an answer now; nothing is stored, counted or logged; 60 a minute |
| GET | `/api/bot/rooms` | bot key only | the bot's own open community rooms; no DMs or groups, no count of them |
| GET/POST | `/api/operator/*` | operator door only (`127.0.0.1:WABI_OPERATOR_PORT`, default 3091) + loopback peer without forwarding headers + `WABI_OPERATOR_SECRET`; the main port answers 403 | break-glass and checkpoint jobs only |

---

## 11. Recovery runbook (for operators)

**Lost owner password, but have recovery codes:**
1. On the sign-in page, "I run this server and lost my password": a code and a new
   password → ownership reasserted, password changed, all tokens revoked.
2. Sign in, look in Admin › People how many codes are left and make new ones if needed.

Codes issued before a transfer of ownership no longer work, whoever holds
them: the transfer spends them. After a transfer, only the new owner's codes recover the server.

**Lost password AND no recovery codes, but have machine console:**
1. Ensure `WABI_OPERATOR_SECRET` is set to at least 24 random characters
   (for example `openssl rand -hex 32`; restart after setting it, and with
   Docker run `docker compose up -d`) and the log shows `Operator break-glass on 127.0.0.1:<port> (loopback only)`.
2. On the server machine (inside the container with Docker), `POST
   http://127.0.0.1:<port>/api/operator/reset-owner` (port 3091 unless
   `WABI_OPERATOR_PORT` is set) with the new owner `userId` → ownership
   reassigned, global tokens revoked. The same request on the main port gets
   403.
3. Log in as the new owner. This changes no password; how to get the old account back:
   `docs/deployment/BACKUP_AND_RECOVERY.md`, "Lost password of the owner".

**Suspected bearer-token theft:**
1. `POST /api/auth/stepup` (re-prove password) → get step-up token.
2. As the owner, `POST /api/admin/revoke/all` with the step-up token → force everyone
   (including the attacker) to re-authenticate.
3. Optionally revoke a specific user with `/api/admin/revoke/user`.

**Rotating `jwt_secret`:** with the server stopped, run
`wabi-instance-snapshot rotate-signing-key --data-dir <data_dir>` as the user
that owns the data, then start it; all existing tokens become invalid and users
re-auth. The command also leaves a marker, so the first start signs everyone
out through the revocation list even when `WABI_JWT_KEY`/`JWT_SECRET` overrides
the file (up to the latest of the command's time, the newest change in the data and
the server's clock; when both clocks are behind, set a new key value before the
first start). Also change that value if it may have leaked. Do not just
delete the file: an existing community then refuses to start. See
`docs/deployment/BACKUP_AND_RECOVERY.md`, "Restore onto a clean Authority".

---

## 12. Configuration / environment variables

| Variable | Purpose |
|----------|---------|
| `WABI_ADMIN_USER_IDS` | Comma-separated user IDs granted admin (in addition to owner/role). |
| `WABI_OPERATOR_SECRET` | Opens the break-glass operator door on `127.0.0.1`; send via `x-operator-secret`. Use at least 24 random characters (`openssl rand -hex 32`); a shorter or example value still opens the door but is warned about. Leave unset to disable (no door). |
| `WABI_OPERATOR_PORT` | Port of the operator door (default `3091`); ignored without `WABI_OPERATOR_SECRET`. If it is malformed, the main port or cannot be bound, or the default cannot be bound, the server refuses to start. |
| `JWT_SECRET` | Override the persisted `jwt_secret`. |
| `<data_dir>/jwt_secret` | Auto-generated, persisted signing secret. |

---

## 13. File map

- `core/crates/wabi-server/src/state.rs` — `is_admin`, `has_role`,
  `RevocationStore`, recovery-code generation/consumption.
- `core/crates/wabi-server/src/auth_extractor.rs` — JWT decode, `stepup` claim,
  `verify_stepup_token`, `STEPUP_HEADER` / `STEPUP_TTL_SECONDS`.
- `core/crates/wabi-server/src/api/auth.rs` — login/register/logout/recover,
  `handle_stepup`, step-up JWT generation, route mount.
- `core/crates/wabi-server/src/api/admin.rs` — `admin_auth`, `admin_auth_stepup`,
  revoke/transfer/recovery endpoints.
- `core/crates/wabi-server/src/api/operator.rs` — break-glass operator.
- `core/crates/wabi-server/src/api/routes.rs` — operator nest inside the API router; the main
  listener refuses it in `app_router.rs` (`refuse_operator_paths`), and
  `build_operator_router` serves it on the operator door.
- `core/crates/wabi-server/src/main.rs` — `resolve_jwt_secret`,
  `into_make_service_with_connect_info`, operator status log.
- `core/crates/wabi-server/src/socketio/wiring_handlers.rs`,
  `dm_moderation.rs` — owner/role protections on realtime events.
- `core/crates/wabidb/src/projections/audit.rs` — `rbac_roles` index + `get_role`.
- `core/crates/wabidb/src/engine/wabi_store.rs` — `get_user_role` trait method.

---

## 14. Tests

- `auth_extractor::tests` (in `auth_extractor.rs`) covers `verify_stepup_token`
  for the valid case and three failure cases (missing `stepup` claim, wrong
  subject, wrong secret). Run with `cargo test -p wabi-server --bin wabi-server
  auth_extractor`.
- The wabiDB audit projection tests cover `rbac_roles` maintenance on
  `role_assigned` / `role_removed`.

---

## Who can open an uploaded file

In `main` since 24 December 2026 (built 23 December
2026). Code: `upload_links.rs`, `upload_uses.rs`. Tests: `upload_link_contract`,
`message_delete_upload_contract`, `upload_range_contract`,
`regional_upload_cache_contract`.

Files people upload are served at `/uploads/<name>`. The name is long and
random. **No room membership is checked, with or without the settings below**:
somebody who left a room, or was never in it, can open its file if they have the
address.

| The owner's switch "Files open from a plain link" | Who can open a file |
|---|---|
| On: what holds until the owner switches it off | anyone who has its address, signed in or not |
| Off | a signed-in account, guest or bot that has its address; and whoever holds a signed link that still counts |

While it is off, the server's icon and banner, and the Reference Desk pictures
while the desk is shown before sign-in, still open for everyone.

**A signed link is a key.** The app asks for one for each file it shows
(`POST /api/upload/links`), because a picture or a video player in a web page
cannot send a sign-in with its request. The link opens that one file for whoever
holds it, signed in or not, until it runs out. That is weaker than "you must be
signed in". It lasts at most as long as the owner sets (1 to 168 hours, 12 unless
changed; at least half of that; a guest's 24 hours at most). It gives nothing its
account does not have already.

What ends a link before its time: its account is banned or switched off, signs
out (that sign-in's links), signs out everywhere, or changes its password; a
reset or a "sign out" by staff; guests are signed out when guest access closes;
everyone is signed out; an old refresh token is used a second time (that sign-in's
links); and the owner setting a shorter life. Making links
last longer, or turning plain links on again, asks for the owner's password.

What does not end it: leaving or losing the room the file is in, and a sign-in that
simply runs out without a sign-out. Such a link works until its own time is over.

**While plain links are on, the length of a link protects nothing**, since the same
address opens without its signed part.

**Bots** get no links (403). A bot sends its key with the request for the file, like
with every other route: `Authorization: Bot …` on `GET /uploads/<name>`. A bot that
does not is refused as soon as the owner switches plain links off.

**The number of plain requests in Admin › Storage is advice.** It counts requests that
would have been refused, since the server started, to help the owner see whether old
apps are still about. An updated app marks an address it uses without a link with
`?lk=0`, and that is not counted. Anybody can write that mark, and it opens nothing.

**Order of the answers while plain links are off:** 400 for a malformed name, then
401, then 410 "removed", then 404. A stranger gets the same 401 for a file that
exists, was closed, or never was. While plain links are on, the old order holds.

**Where the secret part of a link stays out of.** The server's request log keeps
only the path of an address. A signed address that arrives in a message, a
profile, an album or another picture field is stored without its signed part, and
so is one inside the text of a message, an edit, a wiki page, a forum post, a
readable shared note, an incident, a channel description, or a title or caption in
an album or the gallery. The app copies and shares the plain address, and puts a link
only on an address that is as a whole one of its own server's files. Two places stay
open. Other texts are not searched: "Copy image address" in a browser's own menu
gives the signed address, and pasted into a card, a document or an encrypted chat
it stays a key until it runs out. And a reverse proxy in front of
Wabi writes its own log: if that holds whole addresses, it holds links that work
until they run out.

**A settings file that cannot be read** (`upload_links.json`) means the strict
side: plain links are refused and links last at most one hour. The log says so as
an error and Admin › Storage and Admin › Rules overview show it in red. The owner
repairs it by saving the settings there again.

**A deleted message closes its files.** When its author deletes a message, or
staff who may delete it do, each file answers 410 from then on, for everybody
and with any link, if its author uploaded it to that very room and nothing else
uses it. (A bot's post carries no files. There it is each file whose address stands in the text and
that the bot uploaded itself, to that room or without one; in `main` since 24 December 2026.) "Something else" is any other message, a forward, an album, a profile,
an emoji, a wiki page, branding, or any other stored row or settings file that
names the file. An error while looking counts as "in use". This holds whether
plain links are on or off.

- **The file is refused. It is erased from the disk only while the owner's rule says so**
  (see below). Otherwise it stays there. Whoever runs the machine can still read it then, and backups keep it in both cases. In a room with
  the experimental encryption, which nobody independent has checked, what lies on the disk is scrambled.
- Messages that run out by retention, a cleared channel and a deleted account
  close no file. Whether running out should is an open question for the owner
  ([small gaps, second round](plans/2026-12-23-small-gaps-2.md#9-files-of-messages-that-ran-out)).
- A forward keeps the file open. When the last message with it is deleted by
  somebody who did not upload it to that room, the file stays open too.
- In an encrypted room the server knows a message's files from the addresses it
  issued for that room. It cannot see an address that somebody wrote inside an
  encrypted text or note, so it can close a file that such a text still points to.
- The files are looked for after the delete is saved and before anybody is told,
  one message at a time. For a moment the message is gone and its files still open.
  A server that is stopped in that moment finishes at its next start.
- An attachment that a program stores with the whole address of this server (`https://…/uploads/<name>`) gets the short address when
  the message is stored, so its file closes with it. This server's address is the one the program connected to (`Host`), and the
  file has to be one of this server. Every other address stays as written, and so do the words of a message. Attachments stored with a whole address
  before that, or while a proxy hides the address, are left as they are: they count as a use, and their file stays open when the message is deleted.
- A use is found by the file's name. Somebody who writes the address of this server
  with a letter encoded (`https://…/uploads/a%2epng`) in a text is not noticed.
- A download that has begun runs to its end, and copies people have already saved
  are theirs.

**Copies the app keeps on a device** (built 24 December 2026; code:
`frontend/static/sw.js`, `frontend/src/lib/fileLinks/mediaCopies.ts`; tests: `scripts/tests/revocable-media-sw.test.mjs`,
`mediaCopies.test.ts`). Until then the web app threw every file away after showing it and loaded it again each time. Now it
keeps files of at most 16 MB, 128 MB in all, in the browser's storage.

- **A copy is shown only after the server has said, for that very request, that the file may still be opened and is
  unchanged** (304). A file that was closed, whose link ran out, or that asks for a sign-in the request does not have is
  refused as before, and the refusal deletes the copy. Without a connection no copy is shown.
- The small copy of a photo is kept beside it by the same rules, and both are deleted together.
- Copies are also deleted when the message is deleted while the app is open, when a channel is cleared, at a sign-out
  in that browser, and with every update of the app.
- **What this does not do:** a photo that is removed while the app is closed keeps its copy on the device until the app
  asks for it again, somebody signs out, the app is updated, or newer copies push it out (after a week at the latest, once
  a new copy is made). The app does not show it in that time, but somebody with access to the browser's files, or to its
  developer tools on that device, can take it out. A sign-in that ends while the app is closed leaves copies in the same way.
- A picture from an encrypted room is stored as it is on the server, scrambled. Its decrypted form stays in the memory of
  the open window (96 MB at most) and is never written to storage by this.
- Files from before the server recorded their digest are never kept (`no-store`). Nor are parts of a film.
- The desktop app talks to its server without this worker. There the web view's own cache has followed the server's
  `private, no-cache` since the digests came: it asks each time too, but the app cannot delete from it.

**The small copy of a photo** (in `main` since 28 December 2026; code:
`small_copies.rs`, `frontend/src/lib/components/chat/smallCopy.ts`; tests: `small_copy_contract`). The app that sends a photo of
more than 150 KB also makes a copy of at most 960 pixels a side, and the message list shows that one until somebody opens the photo.

- **It has no address of its own.** It is asked for under the photo's address with `size=small` behind it, so the sign-in, a
  signed link and the closing (410) of the photo decide about it. It lies in `uploads/.small/` and is erased wherever the
  photo's bytes are erased. A server that is stopped between the two erases it at its next start. Where a photo stays, as after
  its message ran out, the copy stays too.
- Only the account that uploaded the photo can add it, once, while the photo is open and it may still upload into the room.
- **The sender's app makes it**, so a changed app can send a copy that shows something else than the photo. The full photo is
  one tap away, and it is what a report and a download use.
- **In an encrypted room the copy is encrypted too**, and its width, height and key travel inside the message. Whoever runs the
  server still learns two things that it did not learn before, when it saw only a file, its length and who loaded it:
  - which files are photos of more than 150 KB, because only those get a copy;
  - how many bytes the copy has, which says a little about how much detail the picture has.

  **It does not learn who opens a photo in full** (chosen by the owner on 28 December 2026; code: `message/quietPhotos.ts`, tests
  beside it and in `photo-loading-browser-smoke.mjs`). The app loads every photo whose copy it shows, opened or not, and opening
  one sends no request and changes no order. A photo opened before it is there waits for its turn. One that did not load is tried
  again by itself after 5 seconds, 30 seconds and 2 minutes; until then opening it shows the copy. This costs as much data as
  before there were copies, also where a device is set to save data: leaving photos out there would show again who opens them.
  What can still be seen, as before there were copies: who had a photo near their screen, and when; who saves, shares or copies
  a photo from its menu, which asks for the file again; and who presses "show more files" under a message with many. Somebody
  who leaves the room at once may load only the copies, which tells that they did not open the photos.

  "Whoever runs the server" can be anybody: Wabi is a program that everyone can host. The owner chose on 28 December 2026 to keep
  copies in encrypted rooms on condition that the app says so. It does in two places: above the message field once such a photo is
  chosen in an encrypted chat (`chat.compose.photo_preview_notice`), and in the panel behind the privacy label
  (`privacy.popover.experimental_encryption`). Whoever changes what a copy tells has to change these words too.
- **In every other room** the server can read the photos anyway. There the photo itself is loaded only when somebody opens it, so
  whoever runs the server can tell who opens one, and when.
- An older server ignores the folder and shows the photos themselves. While one runs, erasing a photo leaves its copy on the
  disk, where nothing opens it, until a server with this code starts again.

**A deleted room closes its files too** (in `main` since 24 December 2026, built 23 December 2026; chosen by
the agent, the owner can change it). Every file uploaded in it, or in a room that goes with it, answers 410, unless
something outside those rooms still uses it. A use whose room is not known counts, and so does an error while looking.
Office documents count too: their owner still opens them. Within a minute the bytes of the closed files are erased, whatever
the owner's rule below says, also those of files that were closed before (not in `main` yet, built 1 January 2027; the
owner decided that a deleted room is really erased). An open report keeps a file on the disk until it is closed, by the rules
below, and each erase is written down first, as there. Closing breakout rooms deletes them, so their files go the same way.

**What was written in a deleted room is erased** (owner's answer to H2, 30 December 2026): messages and everything the
room's tools held, from the database, within seconds and also after a stop in between. What stays is listed in
[the overview](architecture/overview.md#deleting-a-room). Who may delete a room is unchanged, and so is closing breakout
rooms, which now erases what was said in them.

**A private chat that everybody in it deleted** takes its files with it: they close and their bytes go, whatever the owner's rule
below says. A file that is used outside the chat, for example forwarded to a room or shown on a page, stays, by the same rules.

### Erasing the files of a deleted message

In `main` since 24 December 2026 (built 23 December 2026). The owner's rule "When a message is deleted or removed, also erase its files
from this server's disk" in Admin › Storage (`erase_deleted_message_files`) is **off** on every server until the owner
turns it on with their password, also after an update. That it exists, that it starts off, and that a report holds a
file were chosen by the agent; the owner can change them. While it is off everything is as described above.

While it is on, a file that a deleted message closes is erased from the uploads folder right after it is closed:

- **Only what was closed by that delete.** The rules above decide it, so a file that something still uses stays open and
  on the disk. What those rules cannot see they cannot protect: a text inside an encrypted chat or note, a document
  not saved yet, and an address with an encoded letter. A stored office document is read as it is shown, and one that
  cannot be read counts as a use, so a single broken document keeps every file open. Such a file is then gone, not only closed.
- **Who can cause it:** the author, and staff for a member below them. When an admin removes the message of another admin
  (the owner's switch for that), the file is closed and stays on the disk. In private chats only the author can.
- **An open report keeps it.** While a member's report about the message, or about another message with the same file, is
  open or being reviewed and its evidence was neither removed nor ran out, the file stays on the disk. Nobody can open it
  in Wabi, staff included, and the report does not name it. It is erased when the last such report is closed, when
  the owner removes the evidence, or within about a minute after the evidence ran out. A flag raised by a word filter
  holds nothing. Reopening a report brings nothing back. When something names the file by then, it stays on the disk and is
  looked at again once a day, at each start and when another report ends.
- **A missing `server_center.json` or other small file** that the server waits for may hold the reports: nothing is closed or
  erased until the start after it is back, or after the owner chose to go on without it.
- **Every erase is written down first** in `<data_dir>/erased_message_files.jsonl`: when, who deleted the message, who
  wrote it, the message, the file, the room if it is a community room, and who closed the report or removed its evidence, if one held this file.
  For a private chat no room is written. Without that line nothing is erased. Whoever runs the machine can read
  and change the file. A line says that the erase was begun; after a stop there can be a second line for one file.
- **A stop at any moment** leaves a file that does not open. What was still to be erased is noted beforehand in
  `upload_closings.json` and done at the next start. When the disk refuses, it is tried again every ten minutes.
- **Switching the rule** either way ends the waiting: what waits for a report then stays on the disk for good.
- **Not erased:** files closed before the rule was on, files of messages that ran out or of a cleared channel, the entry and name of the file in the server's records, copies in the store by fingerprint (`/api/blobs`), in
  Lore, on helper machines, in backups, and what people saved. The disk itself may
  keep the bytes until it writes over them. The server's own copy of the message text is another matter:
  see [the privacy stance](PRIVACY_STANCE.md).

## 15. Recent security remediation (2026-08-18)

A defensive security review of wabi-server/socket.io/addons/Tauri was conducted
2026-08-17. The following findings were remediated in this branch:

### WS-1 — Socket.IO event-level authorization
- `resolve_identity`, `can_access_channel`, `can_access_dm` helpers added to
  `socketio/shared.rs`.
- `on_join` requires valid token (no init payload for anonymous sockets).
- `on_join_channel`, `on_message`, `on_load_history` enforce channel access.
- `on_create_dm` emits `dm-channel-added` to participants only (no broadcast).
- `get_user_highest_role` maps real roles from WDB RBAC.
- `POST /api/channels/{id}/join` self-join route added.

### WS-2 — Unauthenticated endpoints
- SSRF validation (`validate_outbound_url`) for `url-preview` + `image-proxy`:
  http/https only, DNS resolution, rejects loopback/private/link-local/
  multicast/unspecified. Both follow at most 5 redirects; every hop repeats
  the full SSRF validation (fresh DNS, public address only) and stays pinned
  to its approved address.
- Auth-required on preview, image-proxy, LAN, mesh status/config.
- Sync token auth (`x-wabi-sync-token`, constant-time compare, 503 when unset).
- LAN route token uses real user_id + derived HMAC key.
- Webhook delivery disables redirects.
- Removed `dataDir` from sync `/status` response.

### WS-3 — Upload pipeline
- `init-resume` requires session ownership (404 on mismatch).
- `complete_upload` verifies token BEFORE removing session.
- Guest/RBAC consistency: group avatar requires membership, branding requires
  admin, profile picture requires non-guest.

### WS-4 — Auth consistency & revocation durability
- Replaced hand-rolled JWT decoders with `AuthUser` extractor (whiteboard
  handlers, `handle_turn_credentials`, `nodes require_admin`).
- `OptionalAuthUser` gains revocation check — revoked ⇒ `None`.
- Removed dead `extract_user_id`/`extract_user_id_optional` from whiteboard.rs.

### WS-5 — Rate limiting & guest provisioning
- Rate limiter respects trusted proxies (`WABI_TRUSTED_PROXIES` env var).
- Uses `ConnectInfo<SocketAddr>` for peer IP.
- Bounded limiter map with eviction at 10k keys.
- Guest creation rate-limited per IP (5/hour). The count is taken before the
  admission check, so refused attempts count too.
- Guest admission (owner's answer to question 1;
  in `main` since 22 December 2026). `POST /api/auth/guest` admits a
  guest only when the saved `auth_policy` in `admin_policies.json` has
  `allowGuest` exactly `true` and its mode is neither `invite` nor `closed`;
  raid mode and a desktop-hosted server refuse as before. No saved policy, a
  missing `allowGuest` or any other value answers 403 and creates no account,
  and `GET /api/public/auth-policy` reports `allowGuest: false`. An unreadable
  or malformed policy file answers 500 and admits nobody. Every admin
  can switch guests off, choose Invite only or Closed, and start raid mode.
  Turning guests on is different in `main` since 24 December 2026 (built 23
  December 2026): it is the owner's alone unless
  `guest_access_opening.adminsMayOpen` in `admin_policies.json` is `true`. An
  admin's save that would turn guests on is refused with 403 and nothing is
  written; that includes a move from Invite only or Closed to Open sent with
  `allowGuest` true. A switch that is missing, malformed or cannot be read means
  the owner alone. Any admin can also end raid mode early, which lets guests in
  again if the saved setting was on. The Rules overview says "the owner and
  admins" for guest access itself, because admins can always close it; the row
  "Who may turn guest access on" says who may open it.

- The live connection has limits of its own (built 24 December 2026; in `main` since 24 December), because it
  answers before the limiter above is asked. Code: `event_budget.rs`, `rate_limit.rs`.
  - **What one account sends**, over all its connections together. What carries work (messages, edits, deletes,
    reactions, saved boards) is never dropped for being too fast: it waits its turn, in order, before anything is
    locked. 600 points are saved up and 100 come back each second; most events cost 1, a message 2, reading
    history 3, an edit or a saved board 4, the snapshot at the start 30. What the next one replaces anyway (moves
    on a board, cursors, typing) has a lane of its own, 800 saved up and 400 a second, and beyond that
    is left out without a word; the saved board holds the last positions.
  - **What may wait** is bounded: 5,000 events and 16 MB for an account, 256 MB for everybody together. The next one is
    refused, and the sender is told which. An account always keeps a small share (256 KB, or one saved board), so that a few cannot stop everybody. It hears `rate-limited` with the ids, and for a message or a board also its
    ordinary error. The app keeps an unsaved board and saves it again after 3 seconds.
  - **Sound and picture of calls** have a larger limit for each connection, asked before anything else.
  - **New connections**: 200 at once from one address and 20 more each second. One that does not sign in is closed after 20 seconds.
  - **Behind a tunnel or proxy without `WABI_TRUSTED_PROXIES`** everybody has one address. The server sees the
    proxy's header and gives all of them together 2,000 at once and 200 more each second. So 300 people who come back
    after a restart all get in at the first try. A proxy that sends no such header is not noticed: then 200 get in at
    once and the other 100 in the seconds after it (worked out, not measured), because the app tries again by itself. A stranger can use up the shared
    allowance and make others wait; naming the proxy ends that.

### WS-6 — Capability-URL Phase 0 + whiteboard leftovers
- `Cache-Control: private, max-age=3600` + `Referrer-Policy: no-referrer`
  on `/uploads/` and SPA index.html responses.
- Registry-backed kill-switch: `UploadRegistry::revoke/is_revoked`.
- `serve_upload` returns 410 for revoked names.
- Admin routes: `POST /api/admin/uploads/revoke` + `GET /api/admin/uploads`.
  A non-owner admin revokes only its own files, or files whose recorded
  uploader it strictly outranks and that are not in a DM or group; a file with
  no recorded uploader is the owner's to revoke.
- Admin file lists and private chats (fifth reply, answer 4). Admin >
  Storage (`GET /api/server-center/storage`) and `GET /api/admin/uploads` do
  not list, to an admin who is not the owner, a file the upload registry
  recorded as stored in a DM or group that admin is not in, unless the admin
  uploaded it; a recorded `dm-`/`group-` chat id with no live chat counts as
  hidden. Members of the chat and the owner still see it. The storage totals
  (`totalBytes`, `fileCount`) and the per-kind summary still count those
  files, and `hiddenPrivateFiles` gives the number of rows left out (always 0
  for the owner); it names no chat, file or uploader. `?channel_id=` for a
  hidden chat answers exactly as an unknown id does. If a membership check
  cannot be read, either list answers 503 with no rows and no totals. Rows are
  hidden by the chat recorded at upload, not by every chat the link was later
  posted in (see the caveat below). This hides rows in the app and its API
  only: whoever runs the machine can read `upload_registry.json` and the
  uploads folder, and `/uploads/{filename}` still serves the file to anyone
  who holds its name (signed in, once the owner turned plain links off).
- The same rule applies to the admin blob list (`GET /api/blobs`): it leaves
  out, for an admin who is not the owner, a blob tagged with a DM or group
  that admin is not in, unless the admin uploaded it. The owner and members
  of that chat still see it. The response has no count of what was left out;
  if a membership check cannot be read, it answers 503. The upload route
  (`POST /api/blobs/upload`) now checks a blob's chat id against the
  uploader's room access and answers 403 "channel tag refused" to a chat id
  the uploader cannot open, so a member can no longer tag a new blob with a
  chat it is not in, or an invented one, to keep it out of other admins'
  list. Blobs stored before this change, and duplicates of already stored
  bytes, keep the labels they were first stored with. This hides entries in
  the app and its API only: `blob_registry.json` stays readable on disk to
  whoever runs the machine.
- Owner removal of a private chat's file (Question 27). When the owner
  revokes (`POST /api/admin/uploads/revoke`) or deletes the bytes of
  (`DELETE /api/server-center/storage/{filename}`) another person's file
  stored in a DM or group the owner is not in, the first request answers 409
  `confirm_private_chat_removal` with the chat's id and name (a group's name,
  or "DM between <a> and <b>" from its members' usernames). That answer
  already shows the name even if the owner then cancels, and the cancel is not
  logged. The removal runs only on a resend carrying that chat's id
  (`confirmConversationId` in the body or the query). Before anything is
  removed, one line (time, actor, action `revoke` or `delete_bytes`, filename,
  chat id and kind, uploader; no chat name) is appended and synced to
  `<data_dir>/private_file_removals.jsonl` and a warning is logged; if that
  line cannot be written the request answers 503 and nothing is removed. A
  line records a confirmed attempt, not that the removal finished. The file is
  outside WabiDB: whoever runs the machine can read or edit it. Server rank
  gives no extra reach: admins remain refused as above. The gate checks the
  chat the upload registry recorded for the file, not every chat its link was
  posted in: an upload may be unbound to any chat (`api/upload.rs` init with
  an empty channel id), and plaintext messages do not check where an
  attachment came from (`socketio/messages.rs` checks this only for encrypted
  messages).
- Who may offer a file directly (Question 25), in `main`
  since 24 December 2026: each person chooses anybody, accepted
  friends (the default) or nobody (`file_offers.rs`). The server checks it before an
  offer is passed on, and passes an answer only for an offer it let through.
  The refusal has one text for a person who refuses, one
  who does not exist, one who is switched off and a guest. It does say that the
  offer was not passed on; an offer that passes is silent whether the person is
  online or not. Wabi has no list of blocked people yet.
- Direct person-to-person transfers (Question 27). The file itself goes
  directly between the two people over a WebRTC data channel, or through a
  TURN relay if one is set up, encrypted; it is never uploaded. The offer
  passes through the server (`p2p-offer`, `p2p-answer`, `p2p-ice-candidate`
  in `socketio/media_reactions_signaling.rs`): its file name, size, the
  sender's account and name, and the connection details with network
  addresses go only to the recipient's account room `user-<id>`, which staff
  cannot join. So the recipient's app gets the sender's addresses with the
  offer, before they have answered; the sender's app gets theirs only with the
  yes. The app puts the file name into the offer only when the server
  can read that chat anyway, and where somebody had to choose that, only when
  the sender has chosen it too; in every other private chat the offer says `file`,
  and the name goes from device to device with the file. The server does not
  store them, list them, or show them to
  staff in the app; the test looks for them in every file of the database
  and in the uploads (`realtime_security_contract.rs`
  `direct_transfer_offers_reach_only_the_recipient_not_staff`). At the default
  log level they are not logged; if whoever runs the machine turns on trace
  logging (`RUST_LOG=trace`), the WebSocket library (tungstenite's
  "Received message" trace line) writes every message, these included, to the
  daily log file `logs/wabi-server.log.<date>`. A TURN relay, when used, sees
  network addresses and traffic volume, not the file. The encryption keys
  are agreed through the server's own signaling (the offer and answer pass
  through it unchecked), so this protects against onlookers on the network,
  not against a server operator who deliberately alters the offer; it is not
  independently verified operator-blind encryption.
- Whiteboard `serve_whiteboard_file` requires real auth.

### WS-7 — Tauri hardening
- Inside its own window the desktop app is one program: that page can read the sign-ins of every saved
  server. What keeps script of others out is the content policy in `src-tauri/tauri.conf.json`, held by
  `scripts/tests/test_desktop_content_policy.py`.
- Replaced `csp: null` with pragmatic CSP.
- `open_external_url` allowlists http, https, mailto and tel only; a mail link is rebuilt without fields that could attach a local file.

### New environment variables
| Variable | Purpose |
|----------|---------|
| `WABI_TRUSTED_PROXIES` | Comma-separated addresses or CIDRs of trusted proxies for rate limiting. Empty = no trusted proxies. An entry that cannot be read is ignored, with a warning at start. |
