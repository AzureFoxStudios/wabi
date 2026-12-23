# Wabi Project Status

**Updated:** 2026-12-22

**Purpose:** canonical product-status boundary for operators, contributors, reviewers, and AI agents.

Wabi moves quickly. Dated plans and old PR descriptions are useful history, but they are not automatically the current contract. When documentation disagrees about whether something is shipped, this page and the current source should win over older planning documents.

## What runs where (22 December 2026)

- **In `main` and live:** pull request 436 was merged into `main` at `cbada74` on 22 December 2026, and that version was put on the owner's live server the same day. It holds the authorization audit and its build up to `f07d419`, and the AI invites. Most of it was already running on that server since 16 December.
- **Live, but not in `main` yet:** at about 13:12 UTC on 22 December 2026 the owner's server was updated again, from the branch `claude/bold-pasteur-gfch5s` at `228308e`. That brought the repair that keeps pins, quoted replies, GIFs and attachments over a restart, the other repairs from the browser walkthrough, human spaces, the screen for a bot's rooms, the switch that pauses all bots, the whole-server option of the Project connector, and the server's half of the LiveKit removal. At about 16:31 UTC the same day it was updated once more, to `f66c6aa` from the same branch, after a full backup and 14 seconds closed. That brought the AI invite for the whole server with its page in Admin, the private chat between a member and their own AI, the slowing down of password guessing, and the new limits for guests. Checked from outside only: the site answers. None of it has had the checks on real devices.
- **On the branch `claude/bold-pasteur-gfch5s` only, not in `main` and not live:** the set-up without Cloudflare, who may speak in a voice room and staff mutes that hold in its breakout rooms, AIs that answer each other within limits, the Welcome page that no longer takes away an open chat, the Admin pages that fit a narrow phone, and a line in the server's log when it hands out no call relay passwords. The repairs of the set-up scripts and of the Media Node are also on the branch only; they are separate programs, not part of the server. See [the bullets of 22 December](#authorization-audit-december-2026--merged-and-live-newer-work-on-the-branch-only). All of this still needs checks on real devices.
- **Older sections on this page** were written before their work was merged. Where a section below was headed "candidate, not deployed" and its code is now in `main`, the heading says so. "In `main`" does not mean accepted: the browser, phone and desktop checks a section lists as open are still open unless it says otherwise, and what is off by default stays off.
- **No human security review** has been done of any of it. The reviews were done by AI agents.

## Product boundary

Wabi is a **self-hosted communication and collaborative-workspace application for small communities**.

The intended model is:

- one community runs one canonical **Authority** server;
- the Authority owns that community's accounts, permissions, content, and durable state;
- one Wabi client may save and switch among multiple independent Authorities;
- those independent servers do **not** federate, share identities, or synchronize community state;
- optional helpers may improve media, ingress, private reachability, or other scoped functions without becoming additional state authorities.

Wabi is not trying to become a centralized hosted social network, a Matrix/ActivityPub-style federation protocol, or a distributed active-active database product.

## Voice policy integration — in `main`, acceptance checks open

The October 2 integration candidate mounts authenticated voice policy routes,
adds unique-account room capacity and open/muted/listener entry modes, and
binds experimental broker tokens to the admitted Socket.IO device. Current
durable mute/deafen, credentials, receiver consent and fail-closed restriction
reads remain authoritative. Client policy hydration is fenced by server,
account and explicit session. The broker remains default-off and its queued
permission updates do not establish immediate revocation. Actual media/browser
acceptance and final combined server checks remain pending. See the
[integration record](plans/2026-10-02-voice-policy-integration.md).

## Office workspaces — in `main`, acceptance checks open

The October 2 integration uses one active Office implementation: Documents,
optional Sheets and Present, Yjs collaboration, server-owned access/protected
ranges, and versioned JSON workspace records. Private drafts, speaker notes and
original imported files remain local until an explicit sharing or conversion
choice. Channel-associated edits use current membership, credentials and rules
admission; accepted operations retain these guards through durable completion
and request cancellation. Native exports keep origin validation and explicit
save/overwrite consent. Sheets and Present packaging and server sharing remain
independent optional gates. The global 2 MiB JSON request budget remains active;
large local imports can exceed the server sharing/conversion transport budget.
This is an integration candidate requiring browser/native acceptance before a
release claim. See [Office operator contract](operations/office-workspaces.md).

## Authority security hardening — in `main`, release checks open

The September 30–October 1 candidate reconciles the supplied trust-boundary report with
current code. Replication opt-in/authentication, hash checks, strict hex and
Anchor redirect/health controls were already present. Confirmed repairs use
route-template keyed rate limits, a shared trusted-proxy resolver, redacted
public Anchor failures, state-aware step-up revocation and release JWT key
validation. Step-up issuance also refuses password proofs that cross a reset
and shares login's revocation cutoff calculation. Shared stream validation now protects local reaction writes while
preserving Unicode stream identity. The WabiDB engine and stopped snapshot tools
hold a persistent OS advisory lock; old PID-based binaries require a stopped
upgrade and must not run concurrently against the same tree. First-boot secret
publication keeps complete synced bytes and gains a locked atomic fallback for
filesystems without hard links. The local permissions file is untracked and
covered by the runtime-file guard.

The expanded backend pass repairs refresh-token reuse, stale password/profile
writes, duplicate login identities, bot persistence/credential isolation and
owner transfer. Current credentials and resource permissions are retained
through accepted writes, including cancellation, across workspace content,
Project card/wiki/assistant routes, roster updates, jobs and media operations.
Ordinary API JSON now has a separate 2 MiB streaming budget, including
unauthenticated auth and whiteboard document writes; raw file transfers retain
their larger limits. Lower operator and route-local budgets still apply.
Whiteboard role changes require the owner, malformed policy fields fail closed,
and HTTP/live saves serialize policy and version admission through completion;
live patches cannot replace document permissions.
Realtime admission and publication use the same current denial boundary;
revocation evicts idle receivers and breakout controls retain parent policy.
Completed channel bans also fence pending ordinary, board and relay receive
joins. Actual WabiDB relay packets enforce durable mute/deafen policy and
per-device receive consent, including fail-closed handling of corrupt rows.
Real mute/deafen commands now build enforced restrictions, with expiry and
legacy-snapshot recovery before startup. Corrupt restrictions refuse voice
admission and queue deny-all updates for existing LiveKit account identities.
LiveKit token brokering is now an explicit, default-off experimental build
feature: asynchronous updates and old-token reconnects are not immediate media
revocation. The local helper RPC checks are not real SFU acceptance. See the
[media-node gate and limits](deployment/SHARED_MEDIA_NODE_SETUP.md).

Optional Lore routes now confine files by directory descriptors, use private
streamed download/archive snapshots, recheck repository capabilities and
reserve host operations for the current owner. API-selected Git operations
use a bounded anonymous HTTPS bridge that pins public destinations, strips
credentials, and refuses redirects. Patched backend dependencies and the JWT
crypto provider remove the vulnerability advisories in the recorded RustSec
scan. Terminal-client-only `lru` unsoundness and maintenance advisories remain.

A redacted Gitleaks scan of locally available history found historical browser
provider keys plus code/example/test matches. Follow-up matched the provider
values to official Giphy demonstrations and historical Excalidraw public
Firebase configuration. Current whiteboard code uses Wabi's own canvas,
renderer and Authority synchronization; Excalidraw is not a current frontend
dependency. No Wabi-owned private credential was confirmed. No credentials were rotated or
history rewritten. The initial targeted phase passed 2,351 full-workspace tests
after recovery on October 1; the separate WabiDB crash harness (a process-exit harness; no test discards the operating system's page cache, so fsync ordering rests on code review) passed on
September 30 (tests: `core/crates/wabidb/src/tests/power_loss.rs`). Expanded backend acceptance completed with exit 0: **2,635 passed,
zero failed and 11 ignored across 88 groups**, using pinned Rust **1.93.1** and
the recorded addon/broker features. All recorded source and embedded-build
hashes remained unchanged after testing. This is a tested local candidate;
deployment and separately listed release gates remain pending.
Scope, counts and release requirements are recorded in the
[implementation and validation record](plans/2026-09-30-authority-security-hardening.md).
Upload implementation belongs to its separate owner. This does not
establish complete API audit coverage, independent crypto verification,
deployment acceptance or production HA.

The December authorization work (in `main` and live since 22 December) adds an owner-only switch under Admin › Roles, "Admins can act on other admins". It is off by default. With it on, an admin can do these things to another admin who is not the owner: demote them to Moderator or Member; moderate them in community voice; delete or pin their community messages; delete their forum posts, gallery works, feedback and albums in community channels; and end their community presentations. Turning it on needs a fresh owner password step-up. Server contract tests and frontend unit tests cover it; it has not been tried in a real browser. Its warning text was changed after the owner approved the wording, and the Spanish and Thai text has had no native-speaker check. See [Roles](architecture/ROLES.md#admins-can-act-on-other-admins) and the authorization audit entry below.

## Authorization audit (December 2026) — merged and live; newer work on the branch only

On branch `claude/bold-pasteur-gfch5s` (8–9 December 2026, with further rounds on 10, 11 and 12 December), AI agents asked of every way into `wabi-server` (HTTP route, Socket.IO event, `/ws`): can someone reach it who should not? Suspected holes, fixes and repairs were checked by independent AI second readers. **This is not a human security review**; no human security reviewer has checked it. The checks on real devices have not been done.

**Where it is.** Everything up to `f07d419` was merged into `main` in pull request 436 (`cbada74`) on 22 December 2026 and has been live on the owner's server since that day; most of it was already running there since 16 December. That covers the bullets below from the audit itself to build round 8c8, and the first version of build round 8d, parts 1 to 3. Those bullets were written before the merge: where they say "on the branch", it is in `main` now. What they say was not tried is still not tried, unless a later bullet says otherwise. The bullets of 22 December say for each part whether it is live or on the branch only.

- **Verdicts:** 528 entry points: 426 sufficient, 43 public by design, 25 insufficient, 25 not in a production build, 9 uncertain. Of the 25 insufficient, 24 are fixed and 1 is partly fixed.
- **Holes:** the audit's first reading listed 65 holes: 58 are fixed, 4 partly fixed and 3 open. One of the four partly fixed is new since 22 December and on the branch only: a person who lost access stayed in a call on the experimental LiveKit relay. The bundled TURN relay reaching private addresses was fixed on the branch in build round 8c4, in the relay's configuration, and not tried against a real coturn; phone notifications that outlived a ban or sign-out were fixed on the branch in build round 8c2 and not tried on a real phone; the emergency operator commands behind a same-machine proxy (L19) were fixed in build round 8c3 and not tried on a real server. Later checks (sorting smaller notes, and extra hunts) confirmed 13 more holes, and 5 of those are not fully fixed. Each fix came with a regression test meant to fail on the old code first.
- **Reviews:** independent AI reviewers reported 145 problems in the fix commits; 129 were confirmed, 13 judged not a problem, 3 not second-read until 10 December, when all 3 were judged already fixed. 74 repair tasks: 68 fixed, 4 partly fixed, 2 changed nothing.
- **Rank rule:** the owner's rule (owner > admin > moderator > member > guest; staff powers only over a strictly lower rank) was applied on the branch: 84 of 136 mapped staff-power entries broke it, and 78 of those were changed. Any admin can still delete a whole community channel.
- **Fence:** a contract test checks the 377 production API routes in `docs/audits/authz-routes.json`. In the full test build it probes 364 with no credential, checks that the 12 behind switched-off features are absent, and skips 1 duplicate. No route is left on its list of anonymous routes waiting for an owner decision: the add-on list and one add-on's details (`GET /addons`, `/addons/{id}`) now answer 401 to a caller with no credential (owner question 39; `9f574d5`). The two file routes, file download and file details by hash, now refuse anonymous callers with 401: they need an account credential or a paired blob-cache helper machine's node credential (owner question 38; `bf11fda`; still no per-room check). It does not try signed-in callers, and it does not cover Socket.IO events or `/ws`.
- **Round of 10 December:** an AI second reader checked the 18 findings and 3 review problems the audit had left unchecked: 11 findings are real (10 still open, most waiting for owner decisions), 3 findings and all 3 problems were already fixed, 4 are not a problem. A `join` sent right after the live connection said "connected" could be dropped; that was confirmed and fixed on the branch, with an older bug next to it that let a broken connect freeze sign-outs, bans and credential checks server-wide. Twelve smaller gaps were fixed. An AI review confirmed 16 problems in the round (one new lock hang among them), all recorded as repaired. Nothing of this was tried in a real browser.
- **Build round 8b1 (10 December, `c60fe40` to `8787575`):** more of the owner's answers were built on the branch, by AI agents with an AI review. File download and file details by hash need an account or a paired blob-cache helper (38). A staff member no longer sees a report about their own message and cannot handle it (18). A server-muted member cannot start a browser-to-browser screen share in a voice room (20; a share already running is not ended yet). Making an admin, and creating a bot, renewing its key or giving it a channel, need the owner's password again, proven at most two minutes earlier, and the web app asks for it (11). Guests and bots no longer get the helper machine list, and bots and anonymous callers no longer get a helper's address from the media routes (8). Bots get no call relay password (22; its 24-hour life is unchanged). Guests cannot vote on forum posts (6, server only) or request or control project assistant work (4). A private message whose recipient list ends up empty goes to nobody. Review confirmed 8 problems, all recorded as repaired. No stored record changed. Nothing of this was tried in a real browser or on a second device; a server and a blob-cache helper must be updated together, and the owner's own bot scripts need a password proof now.
- **Build round 8b2 (11 December, `5735d8c` to `2edcfc5`):** more of the owner's answers were built on the branch, by AI agents with an AI review. The add-on list and records, the Lore status probe, the payment access policy and the field pilot probe answer 401 to a caller with no credential, and the Steam sign-in return address no longer shows whether Steam is on (39); guests and bot keys still read the add-on list and Lore status, and a Lore connect token also gets the Lore status (the agent's choice, waiting for the owner). In an Announcement channel only moderators and above send or edit messages, start or reply to forum threads, edit forum posts or promote to Lore (14; other writes there are not covered yet). A wiki page is deleted only by its author or higher-ranked server staff (30). Bringing back a detached Lore project, or importing or linking over an existing one, needs `lore.admin` (35). The desktop private-access forwarder refuses requests not addressed to it or from another web page's origin (45, first part; the tunnel key and the open/closed switch are not built). The upload chunk route keeps its token as the only credential, as the owner allowed (46). Review confirmed 13 problems, all recorded as repaired, among them two ways a bot request could hang the bot list. No stored record changed. Nothing of this was tried in a real browser, on a phone, on a real desktop or on a second device; deploy checks that probe Lore or the add-on list must now send a credential.
- **Build round 8c1 (11 December, `b0cf1ca` to `14d06fb`):** more of the owner's answers were built on the branch, by AI agents with an AI review. Guests are refused until the join setting saves `allowGuest` true, so a server that never saved it stops admitting new guests, and the first-run box starts unticked (1); any admin, not only the owner, can still switch guests on, and a server that already saved `true` keeps admitting guests. Admin > Storage, the admin uploads list and the admin blob list no longer show an admin a file stored in a private chat they are not in, unless they uploaded it, and such an admin gets one refusal when trying to revoke it; the owner still sees everything (fifth reply, 4). A blob upload labelled with a room the uploader cannot open is refused. A same-network route for a media room goes only to a helper with the call power. Deleting a folder with "keep channels" keeps breakouts under their voice room, and deleting a voice room while keeping a voice room inside it is refused. The rank-helper list that build round 8b2 left out of date was updated. Review confirmed 4 problems, all recorded as repaired, one of them a server unit test the guest change had broken. No stored record changed. Nothing of this was tried in a real browser, on a phone or on a second device; deploy probes that log in as a guest now get 403 unless guests are switched on.
- **Build round 8c2 (11 December, `eafd701` to `dd7342c`):** more of the owner's answers were built on the branch, by AI agents with an AI review. Closing guest access (guest switch off, invite-only or closed, raid mode, the desktop-hosted server, or an unreadable join setting) signs out guests already inside, at once and at startup; the gentler notice is not built (2). Push stops after a ban, deactivation, staff reset, account sign-out or sign-everyone-out (12). Every sign-in's tokens carry a sign-in id; signing out ends that sign-in, its other tabs, its live connections and its push devices, and leaves other devices alone (fifth reply, 8); the terminal client now tells the server, but the web and desktop app do not yet, so there sign-out ends nothing on the server. A reused refresh token ends only its own sign-in (U2), an out-of-date one gets a plain refusal, and the device that changed its own password stays signed in. New names that only look like another account's are refused, with no setting or clash list yet (9). Staff password resets are recorded and announced in the login answer, with no screen yet (10). Expired messages no longer return when a deleted DM is started again (24). Review confirmed 19 problems; all but one were repaired or, where the code was right, recorded truthfully (the one left: the web profile screen still shows a generic message when a look-alike rename is refused). No stored WabiDB record changed. None of it ends a call on the experimental LiveKit relay. Nothing of this was tried in a real browser, on a phone or on a second device.
- **Build round 8c3 (11 December, `e14a7d5` to `4922d76`):** more of the owner's answers were built on the branch, by AI agents with an AI review. A plain `wabi-instance-snapshot restore`, the new `wabi-instance-snapshot rotate-signing-key` (for a backup restored by copying files) and the desktop app's snapshot restore write a new sign-in key and a marker; on its first start the Authority signs everyone out through the existing revocation list, even when the key comes from `WABI_JWT_KEY` or `JWT_SECRET` in `.env` (since 22 December up to the latest of the restore's time, the data's newest change and the server's clock; the command warns when its clock looks behind), and Lore connect tokens from before the restore end too (42). A desktop restore also stops push to devices registered before it. Revoked bot keys, bans, role and password changes, revoked invites and used recovery codes from after the backup come back as they were. A passive restore holds no key, `activate-passive` needs it copied by hand, and the experimental sidecar lane never sends or accepts it (43); it still copies other secrets. With `WABI_OPERATOR_SECRET` set, the break-glass and checkpoint routes are served only on a separate listener on `127.0.0.1:WABI_OPERATOR_PORT` (default 3091), the main port answers 403 to every `/api/operator` path, and the server refuses to start if that door cannot open (44). Operators who set a secret must move their commands to the door, and a server whose 127.0.0.1:3091 is taken must set `WABI_OPERATOR_PORT`. The "Text file busy" test race was removed. Review confirmed 15 problems, all recorded as repaired. No stored WabiDB record changed. Nothing of this was tried in a real browser, on a real desktop, on a phone, in Docker, on a real server or on a second device.
- **Build round 8c4 (11 and 12 December, `c117b1e` to `e5af214`):** more of the owner's answers were built on the branch, by AI agents with an AI review. The bundled coturn refuses to relay to private, CGNAT, link-local, loopback, multicast and Docker-internal addresses and does no TCP relaying; a new `.env` setting, `TURN_ALLOWED_PEER_IPS`, reopens chosen private addresses, and any other value stops coturn. `scripts/launch.sh` and `scripts/setup-forWindows.ps1` write `TURN_HMAC_KEY` (the old `TURN_SHARED_SECRET` was never read) and switch the server's relay on at a public address: `launch.sh` when that run starts coturn, the Windows script when the TURN profile is kept, although it starts nothing itself. On an ordinary run `launch.sh` keeps relay lines the operator wrote, with two exceptions described in `docs/deployment/TURN_SETUP.md` (a paused switch it turned on itself, and `--reconfigure` or a missing `frontend/.env`, which rewrite `.env` from scratch with no copy, drop hand-written lines and make a new `JWT_SECRET` that signs everyone out); one exception in each script is the same, on Windows too: a `false` left in place after the script's own off switch is switched back on by a later run (since 22 December the Windows script says so when it does it); the Windows script keeps hand-written `WABI_TURN_ENABLED`, `WABI_TURN_URI` and `WABI_TURN_SECRET` lines, except that in this round it deleted ones written with spaces or `export` and wrote every other line of `.env` afresh, which build round 8c7 repaired (`4a42491`, `ef54ac3`, `bca85a6`) (ninth reply, F3). Private access is for registered members: key registration and `/connect` answer 403 to guests and bots, and the listener leaves off keys held by guests, bots, missing accounts and, never the owner's, server-banned or switched-off accounts, older keys included, without rewriting `keys.json` (sixth reply 13; seventh reply P1, whose cut so far waits for the next listener start because a saved ban does not yet refresh it). A key another account holds gets one plain 409 asking for the owner or an admin (P2). Review confirmed 11 problems, all recorded as repaired. No stored WabiDB record changed. Nothing of this was tried against a real coturn, with Docker, on Windows, with the real Tailcat program, on a real desktop, in a browser or on a second device.
- **Build round 8c5 (12 December, `b868f94` to `05f76c7`):** more of the owner's answers were built on the branch, by AI agents with an AI review. The restore guide's build steps work in a fresh checkout and step 7 has a rootless Podman line (42, docs only). The operator door has no rate limit, so a local program can no longer make the right secret wait; only a long random secret protects it. A secret shorter than 24 characters, an example from the docs, or one that cannot be sent in a header still opens the door but is warned about at start (log and stderr) and in every status reply; refusing to start was question T2, and the owner chose the warning on 12 December (a). The door's commands get a fixed 30 seconds whatever `WABI_HTTP_TIMEOUT_SECS` says, its refusals say what was wrong, a `WABI_OPERATOR_PORT` value that is not text refuses the start, and the main port's 403 names no port (44). `GET /api/media/runtime` gives the call relay's host and port only to signed-in members and guests who are not bots; everyone still sees whether the relay is set up (sixth reply 14). A guest gets a media room only in a channel they can open; that was already so and is now pinned by a test (sixth reply 16). Review confirmed 7 problems, all recorded as repaired. No stored WabiDB record changed. Nothing of this was tried on a real server, in Docker, with Podman, with a real relay, in a browser or on a second device.
- **Build round 8c6 (12 December, `087bd9c` to `25b2e7d`):** repairs to the call relay work of build round 8c4, by AI agents with an AI review. The bundled coturn also refuses the same private and internal IPv4 ranges written as IPv6 (42 deny lines in all; not the local NAT64 prefix), which matters only where the relay has IPv6. On a Docker install whose relay its entrypoint sees alone in its network, the relay may pass a call to its own container address, so calls where both people need the relay work again; otherwise those calls are refused and `docker logs` says why (the recommended side of owner question N2, which the owner then chose on 12 December). `scripts/launch.sh` checks every relay line before it writes one, stops only on a line the server would refuse however Compose reads it, warns on a line it cannot be sure of, and never prints a refused value; `docs/deployment/TURN_SETUP.md` says this and that `--reconfigure` rewrites `.env` with no copy. A socket test that timed out under load was slow, not wrong: its per-poll limit was replaced by one 10-second wait (test only); creating breakout rooms is still slow on a loaded disk. Review confirmed 5 problems, all recorded as repaired. No stored WabiDB record changed and no setting was added. Nothing of this was tried with Docker, with coturn in a container, with a real call, in a browser or on a second device.
- **Build round 8c7 (12 December, `b757558`, `4a42491`, `ef54ac3`, `bca85a6`), paused after four of its twelve tasks:** the Windows set-up script. Its tests really run the script, with PowerShell 7 on Linux. It finds the call relay lines the way Compose reads them, spaces and `export` included, and judges them before it writes. A rerun keeps every line it does not own and a usable sign-in key and relay key, and leaves a dated copy of the old file. It stops, instead of making a new sign-in key, when the server already has data and no key can be found (N6, first half). Built without an independent review; AI reviewers read it on 22 December, and what they confirmed was repaired the same day, on the branch only (see below). Not tried on Windows or with PowerShell 5.1.
- **Build round 8c8 (13 December, `7fd1833`):** the call relay in `scripts/deploy-clean.sh`, and records. `scripts/deploy-clean.sh` recreates `wabi-server`, the name `docker-compose.yml` gives that service, and never writes `.env` (N5 a). It says at start whether the relay is on and why, and starts coturn when the server will use it or when the script cannot be sure; `--turn-profile` starts it even when the relay will not use it, except with an empty secret, and `--no-turn-profile` never starts it. [The relay guide](deployment/TURN_SETUP.md) has the exact rule. `scripts/lib/call-relay.sh` holds the relay's rules for this script and `scripts/launch.sh`. The `lore:file-changed` record was wrong: a changed file reaches the channel's members, not nobody. Sentences in eight documents were corrected, and `test_relay_docs_true_words.py` names the ones they replaced. No stored WabiDB record changed and no setting was added. Built without an independent review; the review of pull request 435 read it on 13 December, and what it confirmed was repaired on 22 December, on the branch only. Not tried with a Docker daemon, a real coturn, a browser, a phone, Windows or a second device.
- **Build round 8d, part 1 (13 December, `d99e3e1`):** one task of round 8d. LiveKit support is experimental and off in a normal build. A Media Node paired by several Wabi servers accepted any room name and would sign a join token for, or change grants in, another community's room. It now rebuilds the server's own room name from the job's `tenantNamespace` and `roomId` and refuses anything else, saves the first community a pairing serves, and refuses a later, different one; refusals name the Authority, never the room. The namespace rule was ported from the server's by hand and is checked against nine hand-written examples, not against the server's code. Built without an independent review; the review of pull request 435 read it on 13 December, and what it confirmed was repaired on 22 December, on the branch only. Not run against a real LiveKit server.
- **Build round 8d, part 2 (13 December, `4d6fb16`):** a Media Node can now carry out a job that takes people out of an experimental LiveKit room, which it previously refused as unsupported. Removal runs on its own worker, so a slow LiveKit call never delays a join token, every field of the job is checked before any request, and the node removes someone again if they come back. The Wabi server sends this job since 22 December, on the branch only; the live version does not send it, so there a ban or a sign-out does not end a LiveKit call. Reviewed and repaired like part 1. Not run against a real LiveKit server.
- **Build round 8d, part 3 (13 December, `812d2b3`):** a Media Node can now carry out a job that takes one account out of the experimental LiveKit rooms the job names, for a voice kick or a channel ban, and one that ends the ban. A kick spares a device Wabi let back in after it; a ban does not; the end of a ban sends LiveKit no request. The Wabi server sends these jobs since 22 December, on the branch only. Reviewed and repaired like part 1. Not run against a real LiveKit server.
- **Bot list lock (22 December, `169afca`, `f07d419`; merged and live):** asking whether an account is a bot no longer waits on the bot list's lock, so a key change in the middle of a bot's request cannot freeze the server. No independent review is recorded. A rarer hang of the same kind, when an owner is claimed or reset, was repaired in `ece69f0`, live since 22 December, not in `main` yet.
- **LiveKit removal, the server's half (22 December, merged into the branch at `ab3a377`; in the code of the live version, not in `main` yet):** a Wabi server now sends the removal jobs that the Media Node learned in round 8d. A server ban, a sign-out that reaches the server, a password reset, "sign out everyone", a refresh token used twice and closing guest access ask the experimental LiveKit node to take those devices out of this server's rooms. A voice kick asks for one room and a channel ban for the room and its breakouts, also on the experimental LiveKit relay; lifting the ban ends that. The ban, kick or sign-out never waits for LiveKit; when the removal cannot be done, the log says the person may still be in a LiveKit call. Join tokens go before removals, each LiveKit device name now holds a tag of its sign-in, and the app no longer rejoins a LiveKit call in a loop. Signing out in the web or desktop app does not tell the server yet, so it removes nobody. Both programs must be updated. Tested with the real server and the real Media Node program against a small stand-in, not tried against a real LiveKit server. LiveKit stays an experimental build option that is off by default. An AI reviewer read it, and what was found was repaired (`9b6d644`). Not covered, among others: a timeout, a deleted voice room, a role change that hides a room, and the sign-out of everybody after a restore. No stored WabiDB record changed and no setting was added. See `docs/deployment/SHARED_MEDIA_NODE_SETUP.md`, section 4c.
- **The owner ends one session by its id (22 December, `9bc9138`, `6e9ce43`, live since 22 December, not in `main` yet):** `POST /api/admin/revoke/token` needs the owner's password again, and it ends the whole sign-in the token belongs to: its refresh token, its live connections, its push devices, and the request to the experimental LiveKit node. Before, it ended one token and the device renewed it at once. A token from before sign-ins had an id is still ended alone. No screen uses this route. Reviewed by another AI agent; what it found is repaired in `b21b74f`.
- **Repairs of the set-up scripts and the Media Node (22 December, on the branch only):** what the review of pull request 435 and the review of build round 8c7 found. The set-up scripts (`b522dc1` to `32bd800`, merged at `e49173e`) read `.env` lines the way Compose does, compare addresses as addresses, never print a relay value, and no longer turn on or leave out coturn on a guess: `deploy-clean.sh` leaves coturn out only for a reason it is certain of. The Media Node (`0c4cad0` to `d6d768c`, merged at `67da8f6`) refuses a community that another pairing holds, reads LiveKit's join time and answers in the form of LiveKit's own generated code, keeps up to 1024 removals waiting, and has `--clear-community` and `--forget-pairing` for its operator. AI reviewers read the repairs, with a second reader. `scripts/tests` with PowerShell 7 on Linux: 403 passed for the scripts and 404 for the Media Node, each on its own branch. No Docker daemon, coturn, Podman, Windows or LiveKit server was available. See [the shared Media Node guide](deployment/SHARED_MEDIA_NODE_SETUP.md) and [the relay guide](deployment/TURN_SETUP.md).
- **Human spaces (22 December, merged into the branch at `87c6791`, live since 22 December, not in `main` yet):** the owner can mark a room as a human space, and admins can if the owner allows it. The server then refuses AI accounts there on every way in, and chat, forum posts and reactions written while a room was a human space stay closed to AI accounts when it opens to them again. The mark is in `ai_spaces.json`; a damaged file refuses AI accounts rather than letting them in. A room can also be marked as an AI space; AIs that talk to each other there are on the branch only, not live. AI reviewers read it three times and what they found was repaired (`9a7b5ac`, `357dc68`). Not tried with a real AI connection or on a phone. A human space is not private from whoever runs the server. See [the security model](SECURITY-MODEL.md) and [the policy system](architecture/POLICY_SYSTEM.md#human-spaces-and-ai-spaces).
- **Choices about private chats (22 December, merged into the branch; not in `main`, not live):** four answers of the owner. Everyone in a DM or group can pin (23). Deleting a DM removes it for the person who deletes it, and what was in it does not come back for them; the other person keeps theirs until they delete it too, and then it is erased (24). Each person chooses who may offer them a file directly: anybody, accepted friends (the default) or nobody (25). Bots cannot change notes, whiteboards, albums, forum posts or wiki pages in a DM or group until somebody in it switches that on (26). It also repairs a freeze: saving a whiteboard and sending a message in the same chat at the same moment could stop the server. An independent AI reviewer tried to break it; it got no old text back, and the smaller gaps it proved were repaired or are listed in the plan. Tried in Chromium with two made-up people, one at desktop and one at phone width. Not tried on a real phone, with a real AI connection, or by going back to an older server. On a phone the way to delete a DM is long, as before: hold the DM in the list, Open in side panel, then the ⋯ menu. A real block list and a group leader are not built. See [the plan](plans/2026-12-22-private-chat-choices.md) and [Backup and recovery](deployment/BACKUP_AND_RECOVERY.md#choices-about-private-chats).
- **Repairs from the browser walkthrough (22 December, merged into the branch at `3116aaf`, live since 22 December, not in `main` yet):** AI agents walked through the web app in a browser and repaired what they found. The most important one: pins, quoted replies, GIFs, files and pictures on a message no longer disappear when the server restarts. Pins, quotes and files that were lost before the update stay lost. The first start of the new version builds the read model again with the port closed, and an older build cannot read messages stored in the new form; read [Backup and recovery](deployment/BACKUP_AND_RECOVERY.md) before updating another server. Other repairs: a new channel shows without a reload, guests are not offered what the server refuses them, an unfinished wiki text survives a panel change, and the browser checks run in CI again. AI reviewers read them. Not tried on a phone or on a second device.
- **Bots and AI connections (22 December, live since 22 December, not in `main` yet):** Server Center has a screen where the owner ticks the rooms a bot may use (`17681cb`), and one AI connection can cover every room its bot was let into (`80a512e`, read by an AI security reviewer, six low findings repaired; not tried with a real AI). Known limits of the screen: a bot made a moment ago shows only after a reload, a disabled bot looks like an active one, and a ticked bot is still refused in a room for moderators only. See [Project plugin](features/PROJECT_PLUGIN.md).
- **Password guessing (22 December, live since that day, not in `main` yet):** repeated wrong passwords are slowed down at sign-in, at the "type your password again" step and when changing your own password. Five tries are free, then the waits grow to at most 15 minutes. Nobody is locked out by a stranger: the count belongs to the address and name, or to the sign-in, and a device that signed in before has its own. A right recovery code always works. Password checks take turns, so a flood of them does not hold up a device that signed in before. The web app, the desktop app and the terminal client show the wait. Limit: while all visitors share one address because `WABI_TRUSTED_PROXIES` is not set, a flood on a name can still make its owner wait on a device never used before, and while hundreds of addresses send passwords at once such a device may have to press again. Built by an AI agent and attacked by two others, tested in a sandbox; not tried behind a real proxy or tunnel before it went live. Design: `docs/plans/2026-12-22-password-guessing.md`.
- **What guests see and do (22 December, live since that day, not in `main` yet):** built by AI agents with an AI review. A guest is told only about people in rooms the guest has joined: in the first list, live, over REST and in voice rooms. The owner can switch guests' own pictures off and set a generic one. Guests cannot change Lore files unless an admin allows it, are not offered to call people, and do not see role rooms on Welcome that they cannot open. Closing guest access can give guests notice of up to an hour, with a banner that names the time; until then a guest may reload or lose its connection and come back. Looked at in Chromium at desktop and phone width against a local server; not tried on a real phone or with a second person. Details: rows 2, 3, 5, 7 and 41 of the [authorization adjudication plan](plans/2026-12-08-authorization-adjudication.md).
- **Voice room rules (22 December, on the branch only, not live):** a staff voice mute or deafen placed in a voice room also applies in the voice rooms nested under it (breakout rooms included) and is lifted in the room where it was placed. A person's own mute and deafen come along when they are moved. A listen-only room lets the owner and admins speak unless the room says otherwise (only the owner, or the owner, admins and moderators); rooms made listen-only before this setting let only the owner speak; only the owner can make or undo a choice that silences admins; a timeout or server mute still applies. People see why they cannot speak, and staff see where a mute was put. The same holds on the built-in relay, on browser-to-browser screen shares and on experimental LiveKit, which was tested against a stand-in only. Tried in Chromium with a fake microphone; not tried on real devices or with a real LiveKit server. See [the design](plans/2026-12-22-voice-room-rules.md) and [Roles](architecture/ROLES.md#voice-rooms).
- **Private access after a ban, and who may add a call helper (22 December, on the audit branch only, `94011b6` onward; not live):** a banned member's devices leave the private connection as soon as the ban is saved and come back when it is lifted (`0071936`). The owner's devices stay on, also when the owner's account or the key file cannot be read. Admin › Private access says why a device is not accepted, and the desktop card tells a guest that it is for members (`c24e053`). The owner chooses in Admin › Infrastructure whether admins may add a machine that carries calls; the default stays "the owner and admins" (`641a114`). Built by AI agents with an AI review. Not tried with the real Tailcat program, in the real desktop app or with a real helper machine. The Spanish and Thai texts were not read by a speaker.
- **Announcement channels, deleting channels and look-alike names (22 December, on the audit branch only, not live):** built by AI agents. In an Announcement channel only moderators, admins and the owner add or change anything, now also by file upload, gallery, album, incident, wiki, forum vote, whiteboard, CAD review, game, shared document, presentation and Lore; members read, react and remove their own things, and bots and AI connections add nothing. The web app shows members a sentence in place of the message field and lists Announcement channels in the sidebar; no screen creates one yet. Only the owner deletes channels, unless the owner lets admins do it (Admin, Channels). A name that looks like another account's is refused, unless the owner relaxes that to exact copies (Admin, People); the owner's own name and the service bot's stay protected, and the owner sees which existing accounts look alike. See [the design](plans/2026-12-22-staff-rooms-and-names.md) and [Roles](architecture/ROLES.md).
- **Mutes and timeouts (22 December, on the audit branch only, not live):** a staff mute stops every kind of writing in its one channel. A timeout stops writing in every community channel and takes the person out of community voice rooms and breakout rooms, listening included, until it ends; nobody is put back. DMs, groups and their calls are not touched, and the owner is never stopped by either. The person is told why and until when. Staff end all of a member's community timeouts at once, from a report or from the member's profile. With "Admins can act on other admins" on, an admin can also time out or channel-ban another admin from a report; what the owner placed there, or what has no record of who placed it, only the owner lifts. A new owner setting says whether safety rules skip admins (used when nothing was saved), only block their message, or apply in full; a safety rule's timeout lasts at most 7 days. No stored WabiDB record changed. Tried in Chromium with a fake microphone at desktop and phone width; LiveKit was tested against a stand-in only; not tried on real devices, and the Spanish and Thai texts had no native-speaker check. See [the design](plans/2026-12-22-mutes-and-timeouts.md) and [Roles](architecture/ROLES.md#mutes-and-timeouts).
- **First-time set-up for the owner, who may let guests in, and deleting a voice room (23 December, on the audit branch only, merged at `fea8973`; not in `main`, not live):** the owner of a new server is taken through six short parts after the first sign-in; everything can be skipped, and the Rules overview has a button to come back. Only the owner sees it, and a server that already has an owner is not interrupted. Only the owner turns guest access on unless the owner lets admins; every admin can still close it. Deleting a voice room deletes every room inside it, and the question before it says how many and what stays on the server. Admin › Storage has the switch for bot downloads by fingerprint, which the server had without a screen. Changes that ask for the password again can be saved from the desktop app; before, the server refused them there. Built by AI agents with an AI review. Looked at in Chromium at desktop and phone width in three languages against a local server; not tried on a real phone or in the desktop app itself. The full server tests on its own branch: 2001 passed, 3 failed, the three that always fail on the cloud test machine. The Spanish and Thai texts were not read by a speaker. See [the design](plans/2026-12-22-owner-walkthrough.md).
- **Rules overview, who handles reports, and the Reference Desk before sign-in (22 December, on the audit branch only; not in `main`, not live):** Admin › Rules overview lists every rule of the server for the owner and admins: what holds now, the default, who may change it and a link to where. It changes nothing, and it names a settings file that cannot be read together with what the server does meanwhile. The owner can say that only admins handle reports; moderators and admins stay the default, and moderators keep reading and commenting. The owner or an admin can hide the Reference Desk from people who are not signed in; it stays visible to anyone by default. Built by AI agents with an AI review. Looked at in Chromium at desktop and phone width in three languages against a local server; not tried on a real phone, in the desktop app, on a server built with Lore, or on a server hosted by the desktop app beyond its tests. The full server tests at `ccbd515`, with everything else on the branch: 1986 passed, 3 failed, the three that always fail on the cloud test machine. The Spanish and Thai texts were not read by a speaker. See [the design](plans/2026-12-22-rules-overview.md).
- **Signing out, notifications, and what people are told (23 December, on the audit branch only, merged at `50820de`; not in `main`, not live):** built by AI agents with an AI review. Signing out in the web or desktop app ends the sign-in on the server, its other tabs included, and leaves other devices signed in; if the server does not confirm, the sign-in page says so. The notification switch reads on only when the server still sends to this device. A member is told at sign-in that staff reset their password, and the owner sees the list in Admin › People. Admin › Storage says how many files it does not list. A bot key can register no encryption device. Tried in Chromium at desktop and phone width with a stand-in for the push service; not tried: a real push, a phone, the built desktop app ([plan and choices](plans/2026-12-23-sign-out-and-notifications.md)).
- **Who hears that a room or role changed (23 December, on the audit branch only, merged at `83d9efc`; not in `main`, not live):** built by AI agents. When a room is deleted, moved, closed or opened, only people who could see it are told; everybody else hears nothing, and an app whose check failed is asked to load its room list again without a room being named. A role change or a channel ban names only rooms the person had. Breakout rooms are told only to people let into the voice room. Guests no longer hear what staff do to a named member, except about themselves. The Lore role settings go to the owner and admins only. Rooms kept from a deleted folder stay on everybody's screen. An independent AI reviewer attacked it; what it proved is repaired, among it an older hole: a former admin kept receiving rooms and calls that only the Admin role had opened. Tested with real sockets for eight kinds of account on a local server, not in a browser and not on real devices. Full server run at `ba383c4`: 2020 passed, 14 failed: the 13 known sandbox-only failures and one LiveKit set-up step that failed once and passed in 20 repeats. Lore tests with their feature: 971 passed, the 5 known library failures. See [the design](plans/2026-12-22-room-news.md) and [the security model](SECURITY-MODEL.md#live-news-about-rooms-and-roles).
- **Media rooms of private chats (23 December, on the audit branch only, merged at `83d9efc`; not in `main`, not live):** the note that says which helper machine carries the call of a DM or group closes by itself after about 5 minutes without anybody in that call. The helper is not told, the note stays in a file whoever runs the machine can read, and community voice rooms are left alone. No app screen makes such rooms today.
- **Two-hour relay passwords, AI spaces in the first-time set-up, and file link guides (23 December, on the audit branch only; not in `main`, not live):** a password for the call relay (TURN) opens new connections for two hours instead of 24, so somebody who was banned keeps it for two hours at most. A call that is under way goes on. The app counts the time itself, so a wrong clock on a computer no longer matters; an older desktop app with a clock more than two hours ahead stops using the relay. Found on the way and repaired: in a direct call the answering app threw away the caller's network addresses, so two people who both needed the relay could not connect directly. Not repaired, as before: in a direct call without the server's own relay, a camera that the answering person switches on later is not seen by the caller. The owner's first-time set-up asks what a room is for AI accounts until it is marked, and who may mark rooms. Tried on a real coturn 4.6.1 (the Ubuntu package) on one computer, with Chromium, over UDP and TCP: calls of 11 minutes with passwords that ran out after 30 seconds, and a call between two Wabi apps with this server's own passwords. The full server tests: 2263 passed, 13 failed, all of them known to fail only in this kind of sandbox. Not tried: the bundled coturn image, TLS, two real networks, a call of two hours, the desktop app, other browsers. The Spanish and Thai texts were not read by a speaker. See [how long a relay password lasts](deployment/TURN_SETUP.md#how-long-a-relay-password-lasts).
- **Files that need a sign-in, and deleted messages that close their files (23 December, on the audit branch only, merged at `67227e6`; not in `main`, not live):** the owner can switch off "Files open from a plain link" in Admin › Storage and choose how long a signed link lasts. It is on until then, so nothing changes by updating. Once it is off, a file opens for a signed-in person or bot that has its address, or for whoever holds a signed link until it runs out; the web app fetches and renews those links itself. Room membership is not checked. Deleting a message makes the files its author uploaded with it answer "removed" unless something else still uses them, also while plain links are on; they are refused, not erased from the disk. A sign-out ends its links too. Built by AI agents. An AI reviewer tried to break it twice; what was proven was repaired, and the last repairs were checked by tests only, not by a third review. The full server and engine tests at `1662157`: 3042 passed, 3 failed, all three known sandbox-only failures; 60 of 61 browser checks passed, and the other needs a release build. Tried in Chromium at desktop and phone width against local servers with made-up files. Not tried: a real phone, the desktop app, a real Anchor on another machine. An app that was not updated shows no files while plain links are off. A reverse image search cannot fetch a file then. The Spanish and Thai texts were not read by a speaker. See [the design](plans/2026-12-22-signed-file-links.md) and [who can open an uploaded file](SECURITY-MODEL.md#who-can-open-an-uploaded-file).
- **Desktop app: questions, web links and whiteboards (23 December, on the audit branch only, merged at `909cc67` and `e057f00`; not in `main`, not in any released app):** built by AI agents, read by another before merging. In the released desktop app "are you sure?" does not wait for the answer, so a ban or a delete happens at once; the app now asks in its own window and waits. A click on a web link did nothing or took the whole app to that page; it now opens in the person's own browser. A page that is not Wabi's own, in a window or in a frame, can no longer use the app's own commands. Board settings, the canvas colour, formulas and pasted pictures are saved on a whiteboard again. Tried in a real window on Linux only, not on Windows or macOS; the checks for that are in [the native build guide](deployment/BUILD-NATIVE.md).
- **Desktop app: dead ends (23 December, on the audit branch only, merged at `a92bdc1`; not in `main`, not in any released app):** a click on a file of the community, a mail address or a phone number did nothing in the desktop app; now the file opens in Wabi or is saved, and the mail or phone program opens. A signed file link goes to no other program. DXF and DWG drawings show again. YouTube, Spotify and Sketchfab players, web pages in Glance and STEP, IGES and 3MF models cannot show inside the packaged app, because its content rules let no other site in; they now say so and open in the browser. "Launch game" replaced the whole app with an error page and is not offered there any more. Built by AI agents with an AI review. Tried in a real window on Linux only, not on Windows or macOS. What each address would open up is a question for the owner, on [one page](plans/2026-12-23-desktop-dead-ends.md) with all results.
- **Desktop app: private access answers only Wabi (23 December, on the audit branch only; not in `main`, not in any released app):** built by AI agents. The address that private access opens on a person's computer now wants a key only the app has; a switch there, off by default, lets other programs in. The Tailcat program's own port on that computer is not covered. The same server keeps its address, so a second connection is still signed in. Save buttons open the save window on every system, and dropped files and dragged rooms reach the page. Tried in a real window with a real Tailcat on Linux, not on Windows or macOS. [What, how and what it does not protect](plans/2026-12-23-desktop-tunnel-gate.md).
- **Small gaps closed (23 December, on the audit branch only; not in `main`, not live):** ten items that earlier work had noticed, each shown with a failing test before it was repaired or found to be no problem. A stolen AI sign-in ends when a used token comes back; bots upload and call in a private chat only while its people allow it; with "Guests may change files" off a guest also makes no Lore repos, branches, locks or links; a bot's account gets no live connection with any token; call answers do not tell which accounts exist; the record of a direct call goes with its DM; a server stopped at a bad moment starts again. Built by AI agents and reviewed by an AI, on local servers with made-up accounts; no person has reviewed it, and it was not tried with a real AI app or on real devices. Last full Rust run: 3656 passed, 15 failed: the 13 known sandbox failures, one test corrected since, and one that failed once and then passed 222 times. What was true, what changed and what is left: [the page](plans/2026-12-23-small-gaps.md).
- **Small gaps, second round (23 December, on the audit branch only; not in `main`, not live):** twelve more, each looked at with a test or script first. Ending a sign-in or a ban also cuts a connection that stopped reading; damaged lists of add-ons, call rooms, call helpers and stored files switch nothing on, are not written over and are named to admins; the owner's limit for what AIs write also covers notes, whiteboards, albums and gallery works; a timed-out person's request no longer holds up the Assistant; a hidden parent room is not named; a whiteboard opens at the first try; many small pictures at once all arrive. Whether files should close when their message runs out is left to the owner. Built by AI agents and reviewed by an AI, on local servers with made-up accounts. See [the plan](plans/2026-12-23-small-gaps-2.md).
- **Small gaps, third round (23 December, on the audit branch only; not in `main`, not live):** twelve more, each looked at with a test or script first. What somebody wrote before a ban, a timeout or being taken out of a room is not answered by an AI any more; a bot's uploads and incident reports count in the owner's write limit, and staff who remove a bot's post close its files; settings that nothing obeys (upload and download limits, community nodes, runtime tuning) say so; names that differ only in flags drawn alike are look-alikes; a member takes an open request for an AI back and reads why the owner said no; work sent to a paused AI says that it waits. Two bots that the owner lets post without a call can still talk without an end. Built by AI agents and reviewed by an AI, on local servers with made-up accounts. See [the plan](plans/2026-12-23-small-gaps-3.md).
- **The whole branch attacked at once (23 December, on the audit branch only; not in `main`, not live):** AI agents looked for what breaks where two of these parts meet, on local servers with made-up accounts. Proved and repaired, among other things: five ways the whole server could stand still for good, one request that never ends and held off every ban, a deleted message that could be read back by reporting it, a server ban that locked the owner out, and requests begun before a ban that ended after it. Several of these are in the version that is live today. What stays open, what was found sound and what was not looked at: [the page](plans/2026-12-23-whole-branch-review.md). What an update changes by itself: [the list](deployment/BACKUP_AND_RECOVERY.md#what-changes-by-itself-with-the-update-of-december-2026). No person has reviewed it.
- **A large file on a slow line arrives (23 December, on the audit branch only; not in `main`, not live):** files sent in one piece (Lore project files, call recordings, the file store, backgrounds and pictures) were cut off 30 seconds after they began, even while they arrived steadily, and the web app gave up on Lore files after 15 seconds. The server now gives such a request more time while at least 256 KB arrive in each period of the time limit, and the web app and the terminal app wait for as long as that can take. A ban, a sign-out or a stopped bot ends an upload within a second or two; a 15-minute sign-in that merely runs out does not. A live backup no longer waits for a request whose bytes have not come yet, so neither a slow upload nor a stranger's unfinished request makes it give up. Attachments in chat go in small pieces and were never affected. `main` and the live version still cut off. Tested by `request_time_limit_contract.rs`; not tried over a real slow line.
- **Uploads cannot fill the server's memory (23 December, on the audit branch only; not in `main`, not live):** six uploads (pictures and fonts on a board, chat backgrounds, profile pictures, profile media and server branding) took in the whole file before they looked at its size, and the server's ceiling for one request is 50 GiB unless the owner lowers it. A member could have used up the memory that way. They stop at 10 or 25 MB now. The file store behind `/api/blobs` still takes files up to the ceiling, but writes them to disk as they arrive. Attachments were never affected. `main` and the live version have the gap; a lower `WABI_MAX_BODY_SIZE` makes it smaller there. Tested by `request_body_limit_contract.rs`.
- **Clicks that were lost inside the app (23 December, on the audit branch only; not in `main`, not live):** in an album's list, clicking a picture did nothing and dropping one on another did nothing; the search in the small map of the side panel found nothing, whatever was typed. One part of the app listened for an event the other part never sent. The picture opens and the search finds places now, and a test over the whole app fails when it happens again (`frontend/src/lib/componentEvents.test.ts`). The map and the album were tried in a browser with made-up places and pictures; the order of an album is in the next line.
- **Who added an album item (23 December, on the audit branch only; not in `main`, not live):** an item added to an album from now on records who added it, and that person can take it out again, also when somebody else uploaded the picture; the file and the message it came from stay. Everybody who may open the album can see who added an item (in the data the app gets, not on the screen). Older items name nobody and keep the old rule. The Delete button of an album item did nothing for anybody before; it works now. Whoever made an album, and staff who outrank them, can drag its items into an order that everybody then sees under "Manual order"; a new item goes to the end. That works for albums of up to 200 items and with a mouse only: on a phone the order is shown, but there is no way to change it. "Feature album" is no longer offered, because the server cannot keep it: it would need a second version of the album record, with which an older server may refuse to start. An older version cannot read the new items: see [going back](deployment/BACKUP_AND_RECOVERY.md). Built and reviewed by AI agents, on local servers with made-up accounts.
- **Rehearsal of the next update (23 December, on the audit branch only):** the step from the live version `f66c6aa` to the newest one and back was rehearsed with real servers and made-up data, 100,000 messages among it: nothing is lost, the server is closed for a few seconds, nothing people wait for got slower (one rare staff action takes 2 ms longer), and going back without a backup works until somebody adds a picture to an album. Not tried: real data, Docker, a real phone. Results, and an old gap about a wrong root key: [the page](plans/2026-12-23-update-rehearsal.md); to do it again before every update: `scripts/update-rehearsal/`.
- **The new look (23 December, on the audit branch only; not in `main`, not live, not in any released app):** the owner answered "Add the new look", and `design/polish-2026-12` was merged at `cd967a2`. The web app, the desktop app and the terminal client share one design. Panels lift out of the page, float and dock. In the desktop app and in a browser a panel can open in a window of its own; such a window borrows a short-lived sign-in from the main one and cannot renew it (an ordinary browser tab that remembers its sign-in stays an ordinary tab). An AI agent read the design branch before the merge; no human has reviewed it. **Not in it:** section tabs across the top, which exist only in a mockup. Known: over private access the desktop app offers no windows of their own; a save button inside one is expected to say that the file could not be saved (read from the code, not tried). The desktop app was tried on Linux on a test screen, where four checks stop at a system window or a window button as the version before does; Windows and macOS were not tried, and no Spanish or Thai speaker has read the new texts. See [the hand-over](plans/2026-12-23-design-polish-handoff.md).
- **Full server test runs (sandbox; newest at the end). At `25b2e7d`:** 1625 passed, 12 failed, all 12 known sandbox-only failures. The run on the code of `05f76c7` had 1617 passed, 13 failed: the 12 and one socket timeout under load in `realtime_security_contract::closing_breakouts_needs_to_outrank_every_occupant_and_creator`; build round 8c6 found the cause in the test's own 3-second limit on each long poll and changed only test code (`087bd9c`, `db21568`), and the test passed in the later run and 3 repeat runs. The run at `e5af214` had 1606 passed and only the 12. The run at `4922d76` had 1599 passed and the same 12 failures. The run at `dd7342c` had 1559 passed, 12 failed, all 12 known sandbox-only failures; in one of two more runs `wabi_sync_contract::health_probe_answers` also failed once ("Text file busy" starting a stand-in program) and passed 5 of 5 times alone; build round 8c3 found that race in the tests and removed it (`e14a7d5`, `0656c4e`). The run at `14d06fb` had 1504 passed, 12 failed, all 12 known sandbox-only failures. `staff_peer_classification_contract::every_rank_helper_call_is_classified`, which failed in the run at `2edcfc5` (1495 passed, 13 failed) because two of build round 8b2's repairs moved rank-helper calls into new functions, passes since its list was updated in `b0cf1ca`. `community_voice_never_relays_p2p_call_signaling`, which failed in the run at `8787575` (1473 passed, 13 failed) because the change for answer 20 refused its marker message, was fixed in `5735d8c` and passes. The run at `99d2eb1` had 1458 passed and only the 12 sandbox-only failures. The run at `7fe6412` had 1446 passed and the same 12 failures. The run before had one more failure, `concurrent_opposing_parent_changes_cannot_store_a_parent_loop`, which failed by chance while connecting. Its cause was the tests' connection helper, not the server; the helpers were fixed (`36435a1`, `1ca43db`), and the test then passed 90 runs in a row. The unit-test helper in `src/socketio/shared.rs` with the same flaw was fixed in `b2812b7` and `01cbc47`. The run on the merged code of 22 December (`bb13802`, which has the bot list repair) had 1466 passed and 12 failed, all 12 known sandbox-only failures. The run at `72f5e25` on 22 December (with the whole-server AI invite, the guest limits and the slowed-down password guessing, each repaired after a second review), had 1736 passed and 3 failed, the 3 that always fail in this sandbox once the web app is built in. The run at `ccdca69` (with the AI page and the private chat with an AI, whose program is the one that went live), had 1746 passed and the same 3 failures. The run at `e628371` (with hosting without Cloudflare and the voice room rules, both on the branch only), had 1767 passed and the same 3 failures. The run at `bf6e275` (with AIs that answer each other) had 1795 passed and 4 failed: the fourth, `tailcat_owner_filter_contract::failed_owner_check_is_retried`, showed an older fault, private access starting its listener twice when it is switched on. That is repaired in `6161d48`, and the run at that commit had 1796 passed and the same 3 failures. The run at `6f7ea70` (with private access after a ban and the call helper rule) had 1824 passed and the same 3 failures. The last run, at `776388b` (with announcement channels and names, the choices about private chats, and mutes and timeouts), had 1934 passed and the same 3 failures.
- **GitHub's checks:** on 13 December, on pull request 435's head `4573741`: 25 passed, the whole Rust test suite among them, 3 were skipped and 3 failed, none because of that pull request (see [its review](audits/2026-12-13-pr-435-review.md)). One of the three, the office browser test, failed because of this branch and was repaired in `d06ae5b`. On 22 December, on pull request 436's head `adff8ad`: 31 passed, the Rust tests and the Windows, macOS, Linux and Android builds among them, 3 were skipped, one macOS check had not started when the pull request was merged, and GitHub's code scan failed; its findings were not read for this page. The work after that is in the draft pull request 437, where GitHub shows the checks. An AI agent read the 104 alerts of the code scan there: all are in test code, and what to do with them is a question for the owner.

The branch's own private-details check passes again since `f198aae`. The owner answered the 45 open questions on 10 December (recorded in the plan), and later replies the same day settled the guardrail design for question 32; the questions that still wait are listed in section 3 of [the handover](plans/2026-12-12-authorization-build-handover.md); the four from build round 8b1 were answered on 11 December, build round 8b2 raised four more and one choice to confirm, build round 8c1 raised three more, which the owner answered in the ninth reply, build round 8c2 raised two more, build round 8c3 raised four more, build round 8c4 raised four more, build round 8c5 raised three more, and build round 8c6 raised two more and asked N2 again, which the owner answered (a) on 12 December. Of the answers, these are built, by AI agents with an AI review: 28, 27 and 29 (staff reach into private calls, private-chat files and the bot's chat list), in build round 8b1 questions 38, 18, 20, 11, 8 and 4, the bot part of 22 and the server part of 6, and in build round 8b2 question 39, the message part of 14, 30, 35, the first part of 45 and 46 (left as it is), and in build round 8c1 question 1 and the fifth reply's answer 4, and in build round 8c2 the server part of questions 2, 9, 10 and 12, the defect in 24, the fifth reply's answer 8 and the U2 answer, and in build round 8c3 questions 42, 43 and 44, and in build round 8c4 the sixth reply's 13, the seventh reply's P1 (the listener's check) and P2, and the ninth reply's F3, and in build round 8c5 the sixth reply's 14 and 16 and further work on 42 and 44, in build round 8c6 repairs to F3 and N2 as the owner later answered it, (a). Build rounds 8c7 (N6, first half), 8c8 (N5 a and more of F3) and the first three tasks of 8d (the Media Node's half of S1 and L1) were built without a review and read by AI reviewers afterwards. On 22 December the server's half of S1 and L1, human spaces (K1 and K4, in part), the screen part of 6 and the setting of the sixth reply's 15 followed, and so did questions 19, 20 and 21 (voice rooms, who may speak), 17 and 40 (who handles reports, the Reference Desk before sign-in), the rules overview, the owner's first-time set-up (D1, W3, W4), who may let guests in (G1), deleting a voice room (G3), P3, and the rest of 42 and F3 apart from what waits for a real relay or a live restore, on the branch only (see the bullets above). In the task list, `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`, 386 tasks are built, none is queued and 24 are held, so not built. Before this could be called done: the owner settles the questions that still wait; the remaining answers are built and tested; the real-browser and real-device checks in the report are done; and a human security review. Backlog item B-13 (human adjudication of the November `REVIEW` rows) is not met. See [the audit report](audits/2026-12-authorization-adjudication.md) and backlog items B-20 to B-26 in [the hardening backlog](audits/2026-11-hardening-backlog.md).

## Shared Project Plan and bot wiki access — in `main`

The current worktree adds channel-scoped WabiDB Kanban cards to Planning/Lore Project views, with one permission-checked REST API for people and bot accounts. Card edits require a revision and record the latest editor; an owner can explicitly grant or revoke a bot's Project membership. Admission changes serialize with card/wiki writes, and mutations recheck membership before saving. The Project UI groups Board, Wiki and the channel's Discussion stream, with optional Lore Files for Lore channels. The broken Project/Chat toggle is gone. The existing device-local My Planner is separate and is not uploaded. Wiki page edits now require a current edit token so a stale save returns a conflict instead of silently replacing a newer page.

Three focused real-router/WabiDB tests pass for bot/wiki access and revocation, malformed card rejection, duplicate-operation conflict, a bot edit held behind the membership gate during removal, card create/edit/archive, stale edits, channel isolation, bot ping/history, and card replay after restart. The revoked bot edit is forbidden without changing the saved revision. A disposable loopback Authority test passed with two human accounts and an owner-admitted bot: the narrow bridge wrote a card and wiki page, both humans read them, a bot card update retained attribution, and a bot ping appeared in human message history. In a real browser, one human created a Project card, edited the bot's wiki page, and sent a Discussion message. A second human signed in, moved that card to Done and edited it; the first signed back in and saw the change, while an API read confirmed the second human's editor attribution. Settings Logout was repaired during this test. The browser also showed the redesigned board beside a pinned People panel, listed humans and the admitted bot in the assignee picker, kept the card editor above the panel, and rendered the board/editor at a narrow phone viewport. Hermes and OpenCode 1.18.32/2.0.18 each read the disposable board/wiki through a scoped bot bridge and created exactly one bot-attributed card using the free OpenRouter route; independent human/bot reads confirmed the results and the open browser refreshed to show the new cards. A disposable Iyoku Authority then passed remote human/bot edits, exact restart/reconnect reads and revoked-bot read/write denial. After correcting development-binary frontend packaging with the existing `field-embed` feature, a real browser on Ronin rendered Iyoku's shared Project board and read its bot-created wiki page. The focused tests pass with that feature enabled. Tim's live Authority was audited read-only and healthy. Those first-slice trials did not establish an automatic channel listener, durable worker or failover. The subsequent bounded Project Assistant candidate is described below. No Tim deployment or Pokee integration is claimed. See [the Project workspace contract](features/PROJECT_WORKSPACE.md), [dated acceptance evidence](testing/PROJECT_AI_WORKSPACE_ACCEPTANCE_2026-09-28.md) and [acceptance plan](plans/2026-09-27-ai-workspace-first-slice.md).

## Project Assistant and richer Kanban — in `main`

The candidate now adds a center-stage Assistant view to Project, with human-submitted reply-only or bounded card/wiki work, explicit provider handoff, durable run/checkpoint history and pause/cancel/resume/takeover controls. An optional provider-neutral worker polls one Project, receives no model-facing shell or credentials, and is fenced by run revision/attempt/lease at each tool. Only one run may be running in that Project. Interrupted pending edits require human review rather than automatic retry. This is a native Project conversation surface, not an installed ordinary-channel mention listener or encrypted-DM connector.

Cards now have notes, stable-ID checklists, links to independent cards, and human-only effort estimates. Bots cannot read, set or clear estimates; ordinary bot edits preserve them. A human estimate burndown uses recorded revision history and exposes scope changes/unestimated work. Humans and bots can claim unassigned unfinished cards with conflict checks; explicit reassignment remains available. In-progress cards identify who is working on them. Nine server contracts, four worker-runner tests and one burndown test pass. A real browser exercised human card creation/claim/estimate history, native Assistant requests/replies, pause/resume and takeover. An explicitly authorized disposable OpenRouter free-model trial created a card, then a fresh continuation claimed that card and created its wiki journal; reply-only also completed. Provider failures remained visible with no automatic retries. Independent human/bot reads and a local Authority restart confirmed card/wiki/run replay and protected estimates. Packaging passed with 0 frontend errors and existing warnings. Full evidence and provider limitations are recorded in [the dated acceptance](testing/PROJECT_ASSISTANT_ACCEPTANCE_2026-09-28.md). See [operator/worker contract](features/PROJECT_ASSISTANT.md) and [implementation plan](plans/2026-09-28-project-assistant-and-cards.md). This is a tested local candidate, not a Tim release or a generic coding-agent sandbox.

The September 30 candidate adds an optional, default-off AI Worker Connections addon with a Project-scoped computer roster and explicit manual/opt-in automatic recovery for bounded card/wiki runs. Registered workers use durable contact records, matched provider/model/harness, selected backups, a bounded recovery count and attempt fencing; uncertain pending edits block recovery. A real two-physical-computer trial interrupted the primary process, waited for actual expiry, resumed saved steps on the backup and rejected the returning primary with 409, leaving exactly one card. It used a deterministic provider stub, not a model or native harness. Eleven server contracts, eleven runner tests, four real engine admission/replay tests and old-run JSON compatibility pass; headful desktop/mobile UI acceptance passes. Native Codex chat, repository artifacts and uncommitted-code recovery remain unimplemented. No live deployment is claimed. See [Connections contract](features/PROJECT_CONNECTIONS.md) and [dated evidence](testing/PROJECT_WORKER_RECOVERY_2026-09-30.md).

## AI invites — merged and live since 22 December 2026

The owner picks Codex, Claude or ChatGPT in a Project and gets an invite to send. The
person who receives it signs in to Wabi and presses Allow. Wabi serves the connection
itself, so there is no helper, credential file or code. Codex signed in for real against
a disposable server; Claude and ChatGPT are untested. This replaces the connection-file
screen. See [Connecting an AI to Wabi](features/AI_CONNECTIONS.md).

**An invite for the whole server (live since 22 December, on the branch
`claude/bold-pasteur-gfch5s`, not in `main` yet):** the owner makes one
invite in Server Center > AI and can leave rooms out. The AI can also write privately to the
member who connected it, and the owner can let it into a new channel while making it. A member's AI then moves between the rooms
that both the owner gave it and the member can open, with cards, wiki pages, forum threads
and answers in chat. Tried on two local servers with different owners, with a small MCP
client and with Codex's own sign-in. Not tried: Claude and ChatGPT, which need a public
address, an AI model that really uses the tools, and a real phone.

**Guardrails for AI use (22 December, on the audit branch only, merged at `a1df3d4`; not in `main`,
not live, never used with a real AI account or on a phone):** the owner can mark a bot as paid for by a member, and then only that member decides which
Project may use it for Assistant requests. In chat such a bot answers only that member and their own AIs. Only the member who asked, or staff above them, move
a request to another bot. In forums AIs wait for a person after ten posts in a row, and one AI
makes at most 20 forum, wiki and card writes a minute in one room; the owner can change both. AIs cannot vote, clear a decision or take
a card somebody holds. The bot log covers these writes (ids only), and word filters cover bots' chat posts.
Rules: [security model](SECURITY-MODEL.md); for members: [Project Assistant](features/PROJECT_ASSISTANT.md#whose-ai-pays-and-how-much-it-writes).

**Members' own AIs: the server rules, signing in and the screens (23 December, on the audit branch only; not in `main`, not live, never used with a real AI):** a registered
member can ask for an AI account of their own, and the owner approves it once
with their password. The AI then goes only where its member can go, stops when that member is banned, and staff act on it only
when they stand above that member. The member or the owner pauses it, the owner retires it. The member signs an AI app in with Allow and their password, without anybody seeing a key, chooses its rooms, decides who may
call it (at first only they and their other AIs), and reads its log. Tried with scripted programs on test servers.
Screens: Server Center › AI has the owner's list (approve, deny, pause, retire) and the switch "Members may let their own AI into rooms"; an AI's message in a room says whose AI wrote it; the room's
"AI space" or "Human space" note lists its AIs; staff take an AI out of the room from the message menu. A guest reads only "a member's AI". The Allow page is there too.
The member asks for and runs it on Settings › My AI (tried in a browser with a pretend AI app; not on a real phone). The owner can let members' AIs call the server's AIs; that is off at first.
Rules: [security model](SECURITY-MODEL.md); design: [the plan](plans/2026-12-23-members-own-ai.md).

**AIs that answer each other (22 December, on the branch `claude/bold-pasteur-gfch5s` only, not
in `main` and not live):** in a room the owner marked as an AI space, one AI can call another
by @-mention and gets an answer. Wabi ends such a conversation after ten answers to one call of a person,
after ten AI posts without a word from a member, or when one AI posts too often in a minute.
The owner sets those numbers in Server Center > AI and can switch it off. In every room a
guest's message no longer calls an AI, and an AI answers one message once. Tried with two
scripted clients through the invite on a local server. Not tried: real AI models, what they
cost, and a real phone. Forum threads, wiki pages and cards are not limited by this; see the guardrails above. More:
[Two AIs in one room](features/AI_CONNECTIONS.md#two-ais-in-one-room).

## Direct assistant Project plugin — in `main`, sign-in review open

An optional Node 22 gateway now exposes the existing Project card/wiki tools
over stateless HTTP MCP, with a named tools-only connection profile, private
one-use linking, PKCE/resource-bound OAuth, revocation and completion guidance.
Portable plugin packaging includes the workflow skill and an operator-selected
endpoint without credentials. Twenty-two local connector/authentication/package
tests pass. A dedicated bot completed one disposable card and wiki workflow
on wabi.chat through this gateway, with stale-edit refusal and real Project
revocation denial. This was a direct test client, not GPT Dot. The user’s personal HTTPS endpoint is now deployed on Tim as an isolated
connector container; public OAuth and standard-client card/wiki acceptance pass.
Actual Dot installation/tool-selection acceptance and production authentication
review remain pending. No Authority deployment, provider call,
repository execution or public plugin publication is claimed. Since then the Node
container was replaced: the owner's machine runs the native Rust helper as its
gateway (read there on 18 December 2026). An opt-in
`--loopback-callback` option that lets command-line clients such as Codex sign in
to the hosted gateway is in `main`; it was tested locally only
([record](testing/PROJECT_PLUGIN_NATIVE_SIGNIN_2026-12-18.md)), and it is not recorded
here whether the running gateway has it.
An opt-in `--whole-server` option, which lets one connection cover every room the
server owner let its bot into, is on the branch `claude/bold-pasteur-gfch5s` and not in `main` yet. It needs a server
with `GET /api/bot/rooms`, which the live version has since 22 December, and was tested against local servers only. See
[Project plugin setup and boundaries](features/PROJECT_PLUGIN.md).

## Moderation and newcomers — in `main`, acceptance checks open

The current worktree adds durable local account bans, per-channel bans and timeouts, server-side checks on authenticated HTTP/realtime paths, and case actions recorded with actor, target, reason and outcome. Operator IP deny entries use configured trusted-proxy address semantics; they remain weak shared-address restrictions. A report preserves only the explicitly selected message snapshot; the owner can remove it or set a lifetime for snapshots in new reports. Automated safety flags create cases without a content snapshot. Backups and staff comments have separate lifecycles. No global Wabi ban service or universal content log is involved. The Server Center and blacklist sidecars now reject damaged data at startup rather than treating corruption as empty policy. Existing WabiDB ban/mute events are not the enforcement path. See [operator recovery](deployment/MODERATION_POLICY_RECOVERY.md).

Owner browser and desktop host setup can choose and edit starter text/voice channels. New Authorities use a server-level Reference Desk for arrival without creating a Reception channel; existing Reception channels remain valid and operators can still add one through channel creation. Server rules now have revisions, a readable member dialog, and optional acknowledgment before community messages, edits, reactions, several channel content routes, and upload publication. Reception guides members with room descriptions and operator-defined community roles. Registered members can select those roles themselves; the Authority persists the choices and gates linked rooms. Staff roles remain staff-assigned. Separate room switches personalize the client's sidebar and do not grant access; Reception also exposes the existing desktop server-rail preference. Admins can set a persisted minimum server role for ordinary channels; discovery, reads, joins, and live subscriptions use these gates. A time-bounded raid posture temporarily requires invitations for new accounts and pauses guest joins. Closing guest access (guest switch off, invite-only or closed join mode, raid posture, or an unreadable join setting) also signs out guests already inside: their sessions are revoked, their Socket.IO and call-state connections are cut and their sign-in is not renewed; a relay (TURN) password already handed out stays valid until it runs out, and a call on the experimental LiveKit relay is asked to end only when both the Wabi server and the Media Node program have the LiveKit removal (on the branch only since 22 December, never tried against a real LiveKit server). Unsupported verified/email-verification admission is refused rather than presented as protection; an existing verified policy requires an admin to choose open, invite, or closed before new registration. These behaviors are in `main` and still require disposable restart/browser acceptance before a release claim. Full participation-route coverage and robust ban-evasion defenses remain open. See [the implementation plan](plans/2026-09-27-moderation-and-arrival.md).

## Direct DM when the server is down — in `main`, device checks open

Built on 2026-12-01: a 1:1 DM that uses experimental encryption offers "Talk directly" once the server has been unreachable for a few seconds.
- **How it connects:** the two people swap two short codes by hand (a text message, another messenger, or by showing them). Each code is signed with the device key the other app already pinned. The apps then connect over a WebRTC data channel.
- **Encryption:** an extra ML-KEM-768 layer is added inside the connection when both browsers support it. The bundled Chromium 158 does; Firefox has it behind a setting; Safari is unknown.
- **What is kept:** text only and nothing saved. The chat is not added to the conversation when the server returns.
- **What it reveals:** connecting shows each person the other's IP address, and the dialog says so.
- **Not covered:** group DMs, the Linux desktop app (no WebRTC), and QR scanning.
- **Verification:** unit tests, plus a two-account headful Chromium smoke that stops a disposable Authority. Two real networks, NAT traversal without TURN, phones, other browsers and the desktop apps are not verified.

See the [design](plans/2026-12-01-direct-dm-when-server-down.md) and the [encryption research](research/2026-12-01-encryption-baseline-rsa-signal-matrix.md).

## Friends and direct message repair — deployed on Tim, pending phone acceptance

The `codex/friends-dm-release-20260925` branch adds server-local friend requests
and accepted friendships, plus direct message room, fanout and history repairs.
The friend relationship is a durable Authority record; it does not grant access
to a DM. The tested release binary and embedded static frontend were deployed
to Tim on 2026-09-25. A disposable two-account browser test covered desktop,
mobile viewport and embedded PWA queue/reconnect behavior; the public page,
health endpoint and realtime handshake passed after deployment. Physical phone
acceptance remains pending, and this branch has not been merged into `main`.
See [the rebuild contract](plans/2026-09-25-friends-and-dm-rebuild.md).

The 2026-09-25 follow-up (`7cfed649`) is also live on Tim. It makes People
menus, profile and friend actions usable by mouse and touch, fixes mobile
navigation into a full direct message view, and adds a center-stage group chat
with creation, membership controls and older-history loading. Timed retention
changes now affect only messages sent afterward; the five-second policy sweeps
quickly without deleting earlier history, and the message timer and room badge
have been refreshed. The follow-up passed disposable two-account browser and
installed-PWA flows, group and retention regressions, and public health/page/
realtime checks. Physical-phone acceptance is still pending. Live mode can
temporarily hide older durable history while selected, and messages deleted
before this repair cannot be recovered.

The 2026-09-26 follow-up (`88db86a7`) is live on Tim. It fixes the realtime
startup race and installed-PWA delivery through HTTP polling, makes Friends
requests and notices visible, keeps DM previews current, and refines the
DM/group layout and per-message timer badge. A disposable two-account browser
run covered phone-sized installed PWAs, offline replay, friends, group and DM
messages, and 30-second to 24-hour to 5-second retention changes. The exact
release passed a fresh embedded-build smoke check; Tim's public page,
health/readiness and Socket.IO polling probes passed after the swap. Physical
phone acceptance remains open.

### Experimental conversation encryption — deployed on Tim

The Tim release branch adds an experimental default for newly created DMs and
groups. Each new room starts encryption-pending, except a member's private chat with
their own AI, which the server has to read and the Allow page says so. Registered participants'
clients create device keys, and the room can switch to encrypted text only
after every participant has a registered device. The Authority rejects
plaintext sends while encryption is pending. A participant can explicitly
choose server-readable chat instead; that choice stops automatic enablement,
and **each sender** must confirm server-readable mode before sending plaintext.
The original rollout left earlier rooms in their previous mode. Damaged
encryption-registry state blocks sends and key changes
instead of silently resetting. The cosmetic “Sealed / Private / Open” menu no
longer appears as a security control. This rollout remains under acceptance
testing, including physical phones, and is **not an independently verified
E2EE or operator-blind guarantee**. See [the privacy stance](PRIVACY_STANCE.md)
for the trust boundary.

The 2026-09-26 follow-up (`e2639368`) is live on Tim. It registers signed-in
browser devices and upgrades **future messages** in older readable rooms to
experimental encryption once every participant has a registered device, unless
an explicit server-readable choice is in force. Historical plaintext remains
server-readable. It is in `main` now; physical-phone acceptance and
independent E2EE verification remain open.

### Shared conversation notes — deployed on Tim, pending phone acceptance

`codex/dm-call-notes-followup-20260926` adds a collapsed-by-default Shared notes
panel for DMs and groups. Saved notes use a separate Authority-backed store,
membership checks, author-only updates and revision checks, with live refresh
for recipients. Existing personal browser Notes remain private and are not
uploaded automatically. Readable rooms store readable notes; experimental
encrypted rooms store signed ciphertext envelopes and pending rooms reject
plaintext. Shared notes outlive message timers until removed or the room is
deleted, and Authority data-directory backups include them. The 2026-09-26
follow-up is live on Tim and in `main`. See [Local Notes](features/LOCAL_NOTES.md)
for the detailed storage and backup boundary.

The exact release binary SHA-256 is
`57452407550d192214e6d4362325b84b689aea169a508f9e0e0ce0e2b87e565c`;
its embedded PWA build ID is `bc3da61ab7d3546f`. Tim was stopped for a full
data/uploads/config/binary backup at
`/home/operator/wabi-backups/authority-20260926-dm-call-notes-followup` before the
swap. Disposable two-account tests covered encrypted shared-note delivery and
reload, default-relay DM/group camera frames, and two controlled phone PWAs
exchanging durable messages, including HTTP polling and offline replay. Tim
origin and public readiness, application shell, protected note/admin routes,
realtime polling, and the Lore addon passed after restart. Physical devices
remain an acceptance gate.

## Activity center — in `main`

The current working tree moves Friends out of Messages and adds a center-stage
Activity view. It combines friend requests from signed-in saved servers,
current-server unread conversations and loaded-channel mentions, plus a separate
Following view for locally followed channels across saved servers. The inactive
server follow poll reads bounded, authenticated channel history; it does not
federate Authorities. Notification settings now link to this behavior, including
a switch for inactive-server followed-channel system alerts. Message preview
text in followed snapshots is kept in memory rather than local storage.

This is not a durable all-server notification inbox. Unfollowed mentions and DM
unread state on inactive servers are not aggregated, and Web Push still supports
test delivery rather than normal message dispatch. Emergency priority alerts and
distinct sounds are not implemented. See the [notification contract and gaps](features/NOTIFICATIONS.md).

## Social polish wave — in `main`

The working tree adds device-type hints in call/audio pickers, a reviewed batch-leave
flow for server-local group DMs, a bundled static name-style pack, and chat game
suggestions from the sender's explicitly server-shared Games board. Group cleanup
does not infer inactivity from an unloaded message cache; users select the groups
they intend to leave. Game insertion is readable text with a safe store link for
Steam entries, not a protocol-level notification or a claim that Wabi tracks
live game activity. Name presets have a plain rendering fallback. See the
[implementation plan](plans/2026-09-26-social-polish-wave.md).

## Profile creator and presentation — in `main`, acceptance checks open

The working tree adds an editable name/plate studio with typography, gradients,
glow and slow shimmer, plus versioned design-file import/export. Names and plates
use shared rendering in messages, People and profile cards. Appearance offers
one plain-profile switch and separate names, plates, artwork and motion controls;
app/OS reduced motion keeps profile images still and stops name shimmer.

Profile saves now wait for an owner receipt, preserve existing layout/profile
values and broadcast saved updates to other viewers. Full profile dialogs work
for self and other members; complete profiles also open in the existing optional
right dock and expand back into the large card. Profile targets follow live
account data and clear on server/account/logout changes. The artist guide
specifies a recommended 1200 × 400
banner, 512 × 512 transparent decoration, image formats, upload limits, cropping
and downloadable artboard templates. Two example looks include a painted banner,
a four-second animated WebP/GIF banner, editable animation source and portable
name/plate designs. See the
[profile contract and showcase gaps](features/PROFILE_DESIGNS.md) and
[artist guide](features/PROFILE_ARTIST_GUIDE.md).

Server emoji catalog, upload conflict/error and reaction-identity fixes are also
in this candidate. Super reactions, emoji confetti, profile-wide effects/frame
authoring, verified connections and a design marketplace remain unimplemented.
Focused tests and a static frontend build pass; local browser checks use a mock
transport. A live two-account showcase, physical phones and native webviews
remain acceptance work.

## Service access — in `main`, limits below

Admin Roles now includes separate custom service roles, inline service/member
pickers and protected built-in grants. The additive WabiDB model and explicitly
registered TCP gateway preserve account/admin/Tailcat boundaries. Native
printer/game/remote-support client setup is not automatic; see
[service access contracts and limits](features/SERVICE_ACCESS.md). A
[physical Tailcat port and service-role check](testing/TAILCAT_SERVICE_PORT_FIELD_2026-09-27.md)
connected to Ronin's RustDesk TCP listener with a device-limited pipe, then
separately carried HTTP bytes through Wabi's role-gated TCP gateway from
Ronin to iRonin. The native RustDesk client also reached its password prompt
through a temporary Tailcat TCP bridge; full screen control awaits RustDesk
authentication. The native app was not integrated with Wabi roles.

## Independent personal Planner — in `main`, device checks open

The candidate adds `/personal` and a login-screen entry for Calendar, Board, Journal and Projects without community login. Browser personal records have a separate IndexedDB identity. Tauri personal records use an origin-checked private IPC operation in the bundled server sidecar, storing versioned local JSON snapshots without launching a listener, community Authority or provider. Revision conflicts preserve recovery drafts; existing account Planner data is not migrated automatically. Scoped Rust tests, real sidecar process readback/restore, frontend checks and a real browser personal flow were exercised. A September 30 Linux Tauri/WebKit build with both real sidecars passed native project/task/event/journal save, code/image payload retention, quit/reopen, actual backup/recovery downloads, additive import and missing-sidecar draft/retry. Installed-package, non-Linux, physical power-loss and kernel-isolated offline acceptance remain open. Personal publication, AI access and device sync are not implemented. See [Local Planner](features/LOCAL_PLANNER.md), [initial acceptance](testing/PERSONAL_PLANNER_ACCEPTANCE_2026-09-28.md) and [September 30 follow-up](testing/CODEX_AND_PERSONAL_ACCEPTANCE_2026-09-30.md).

## Desktop hosting — in `main`, not a released installer

This brings the older Desktop Host
Mode work into the desktop app, with local owner setup, saved community
identity/location, an owned Authority process, explicit LAN sharing, single-use
invitations and stopped backups. Normal desktop packaging now stages the
Authority alongside the client; mobile remains client-only. See the
[hosting guide](deployment/SELF-HOST-GUIDE.md) and
[implementation and validation record](deployment/DESKTOP_HOSTING.md).

Host now offers Simple or Configurable setup. Simple ends at a ready community
with an invitation action, discovers active private IPv4 addresses after LAN
opt-in, and asks the user to choose when several networks are present. It does
not infer internet reachability. Tailcat first-time invitation enrollment is
still separate unfinished integration work; existing member transport is not
an automatic remote join flow.

This does not certify existing downloads, clean-machine installation, upgrades,
Windows/macOS runtime behavior, remote reachability or physical-device calling.
As of 2026-11-10 the Windows CI job's real-Authority smoke test (first start,
owner registration, restart, profile lock, snapshot and restore) passes for the
first time, after the fsync and stream-directory fixes in PRs 287 and 293. Before
those the Authority could not start on Windows at all. This is one smoke test on
a hosted CI runner, not acceptance on a real Windows machine.
The app does not automatically provision internet/private access or a system
service. A saved local community is started from Server status after reopening
the app. Server-readable content remains server-readable.

## Local field pilot — in `main`, off by default, not field validated

The working tree contains the invitation QR and an operator-enabled
(`WABI_FIELD_PILOT=1`) Authority field session API with a Maps workspace pilot
for manual check-ins on a shared schematic. These changes exist in the source
checkout; no package, release, or deployment of this pilot is recorded. An
existing installed Wabi will not show it. A build from this checkout needs the flag on
the Authority to show the field board. An owner/admin starts a time-bounded
session, invited registered members consent before reporting, and the leader
can acknowledge help or remove a participant. Reports and positions are kept
in a separate plaintext sidecar with a bounded expiry sweep; see
[backup and privacy limits](deployment/BACKUP_AND_RECOVERY.md#field-pilot-sessions)
and the [local trial plan](plans/2026-09-27-local-field-communications-trial.md).
Focused backend tests cover auth, consent, revocation, help acknowledgement,
expiry and corruption. Mixed-phone, hotspot, NFC and real outing acceptance
remain open. The pilot is voluntary manual reporting, not automatic tracking,
emergency response, radio transport or a safety certification.

## Network health and volunteer boosters — in `main`

The working tree adds Admin network/process observations, the current helper
roster and media assignment counts, Tailcat pipe-port/device access controls,
and optional member file-cache boosters. Volunteers opt in per app session;
normal Authority downloads remain the fallback. Direct peer delivery and
interrupted/corrupt-peer fallback have passed both a loopback rehearsal and a
[three-machine browser field run](testing/BOOSTER_FIELD_TEST_2026-09-20.md).
The Janya–Tim peer path used public UDP; another tested pair fell back to origin.
Small-file peer startup was slower than origin delivery.
This is scoped attachment delivery, not generic distributed compute, media
capacity certification, mesh networking or HA. See [volunteer booster operations](deployment/VOLUNTEER_BOOSTERS.md)
and [candidate acceptance](testing/NETWORK_BOOSTERS_2026-09-20.md) for exact limits.

## Production finish — in `main`, acceptance checks open

The current worktree develops a [Reference Desk arrival surface](plans/2026-09-27-onboarding-reference-desk-reader.md): the server identity opens an overview of rules, roles, room visibility and help with a separate choice editor. New accounts enter its welcome view; an Authority-side pending marker resumes interrupted introductions and clears when the member leaves welcome. New Authorities no longer create a required Reception channel. Existing Reception channels remain valid. Server Branding can publish a welcome message, help text/resource link, a suggested starting text room, structured text/link/role poster blocks, and a moving GIF/WebP desk background with a still image for reduced motion and pause, plus an optional focused first-visit view. The optional opening preference selects Reference Desk or Messages in center stage and is scoped to account/server on this device. Guest entry obtains a temporary Authority credential so the desk and rules load; guests cannot self-assign member roles. Imported Reader images now have content-derived identity and local pen/highlight/text/erase/undo/export controls. General forms, full invite-destination restoration, and media processing polish remain open. A disposable browser has exercised welcome, returning desk, role poster choice, and guest guide access; these worktree features are not yet a merged release.

`codex/production-finish-20260915` adds account/server-scoped local Notes with transactional saves, independent editor drafts, conflict recovery, trash, titled wiki-links/backlinks, explicit legacy recovery, JSON backup/import, portable Markdown archives, keyboard link completion, a reading view, explicit broken-link reconnect and a shared scratchpad. Reader storage upgrades preserve older writing, and a scoped return control links Reader copies to their source notes. Profile annotations now use scoped, revision-checked writes. See [Local Notes](features/LOCAL_NOTES.md) for storage boundaries, backup limits and unfinished acceptance work.

The October 1 local UI candidate adds basic editable handwriting sheets to personal Notes and moves notebook backup/import/recovery into a localized settings dialog. Geographic Maps use a bundled vector renderer with building heights and four artistic palettes, with online OpenFreeMap tiles by default and a build-time alternate style URL. Local browser rendering and frontend checks are recorded in [the annotated UI pass](plans/2026-10-01-annotated-ui-pass.md). These additions are local candidates; this does not claim a Tim release, offline map tiles, a painting editor or native media acceptance.

The current worktree redesigns local Projects around a searchable inventory and selected-project Overview, moving charts to optional Reports & sprints and retiring standalone Insights navigation. Overview includes descendant task counts; Journal opens a wider entry stream. Shared card links now offer searchable entity selections and context previews. Local Journal supports formatted/code content and image/text-file input. Names attached are explicitly metadata rather than publication. These changes do not add shared calendar/journal/project-tree state or automatic AI launch.

The candidate also scopes device-local Planner data to its server/account, retains competing or failed-save drafts, and replaces destructive imports with validated additive imports. Planner server sync is unavailable. Recurring calendar occurrences render with local-date handling and explicit whole-series editing. See [Local Planner](features/LOCAL_PLANNER.md).

This candidate also contains the production-finish entry-page, mobile-panel and authentication repairs tracked in the [campaign ledger](plans/2026-09-15-production-finish-campaign.md). Candidate checks do not promote the deployed website, full workspace suite, native devices, self-host installation, restore procedure or physical-device calling to production-ready status.

## Available in the current main product line

### Communication and community

- Text channels, direct messages, group conversations, replies, typing/presence, guest access, roles, and owner/admin controls.
- Voice, video, and screen sharing with the existing Wabi call stack and optional TURN/SFU deployment support.
- Multi-server client/server switching while keeping each server an independent trust boundary.
- Custom server branding and a substantial theme/customization system.
- **Optional Translator Assist:** per-user on-demand and viewport-aware automatic message translation through local or explicitly chosen self-hosted LibreTranslate. It is disabled by default, bundles no language models, and does not proxy translation plaintext through the Wabi Authority.

### Workspaces and creative review

- Shared whiteboards and wiki/content surfaces.
- Dockable center-stage workspaces for communication and non-chat tasks.
- Long-form Reader workspace with search, outline, bookmarks/notes, continuous/paged reading, focus mode, and supported text/image imports.
- CAD/model review:
  - DXF read-only 2D viewing and markup;
  - DWG through an optional operator-provided `dwg2dxf` helper;
  - 3MF import into the normal 3D viewer (web version; the packaged desktop app cannot load the 3D engine);
  - STEP/STP/IGES/IGS import through OpenCascade WASM into the normal 3D viewer (web version, as 3MF);
  - Model Space / Paper Space layout handling and detection of spatial model content.
- Lore project workspace with file/history/review/local-folder workflows when the optional external Lore integration is available.

  September 30 follow-up: a disposable live Git mirror and native Lore upload
  passed file-byte/revision/readback checks after installing missing `git-core`
  in Tim's running container. The mirror manifest still lacks its Git revision
  in the live release. Detach, mutable-head download cache and missing-file HTTP
  fixes are local candidates; 35 addon unit tests and 16 API/credential tests
  passed. Existing repositories were preserved. This does not prove full AI
  Lore tooling, automatic folder sync or multi-computer acceptance. See the
  [dated acceptance record](testing/CODEX_AND_PERSONAL_ACCEPTANCE_2026-09-30.md).

### Platform and deployment

- One Rust `wabi-server` core containing the API, realtime services, embedded static frontend, and WabiDB.
- WabiDB as the in-process durable state engine; no external SQL/STDB database is required for the normal Authority deployment.
- Docker/Podman single-machine deployment.
- Tauri desktop source/build path. On Linux the desktop app's calls are relay-only: the system webview (WebKitGTK) has no WebRTC, so direct P2P calls, LiveKit and P2P file transfer are refused there, and it applies no echo cancellation. Microphone permission and a two-client relay voice call (with received relay video) are checked by native smokes on one machine; camera and screen share from the Linux desktop app, and a call between two machines, are not yet verified. An opt-in native voice engine (`WABI_NATIVE_VOICE=1`) adds echo cancellation, noise suppression and gain control on the relay path; it passes the same automated call but nobody has listened to it, and LiveKit is not reachable through it from the app yet. See the [Linux desktop media work record](plans/2026-11-20-linux-desktop-media.md).
- Optional coturn, LiveKit, SRT media gateway, Cloudflare tunnel profiles, and other helper services.
- **Restore clock and set-up scripts (22 December, on the audit branch only; not in `main`, not live):** the sign-out after a restore also holds when a clock is wrong, the Windows script checks the call relay's address by the server's rule, and neither set-up script writes that address into the app files any more. Tried in a sandbox: the real server and restore tool on Linux, the Windows script under PowerShell 7. Not tried: a machine whose clock is really wrong, Windows, Windows PowerShell 5.1, Docker, a real coturn, a real desktop restore. Design: `docs/plans/2026-12-22-restore-clock-and-setup-scripts.md`.
- **Hosting without Cloudflare (22 December, on the branch `claude/bold-pasteur-gfch5s` only; not in `main`, not live):** `docker-compose.proxy.yml` with `Caddyfile.proxy` puts Wabi behind its own Caddy, `WABI_FRONT_DOOR=proxy` makes `launch.sh` use it, and a guide shows a home server behind a rented relay over WireGuard. `docker-compose.tunnel-edge.yml` lets people who keep the tunnel see real visitor addresses. A public Cloudflare quick tunnel no longer starts unless it is named, new set-ups leave Google STUN off, and `launch.sh --reconfigure` keeps a copy of the old `.env`. Tried in a sandbox with real containers and a locally made certificate: visitors are told apart, forged address headers change nothing, and port 3001 is shut from outside. Built by an AI agent and attacked by one other, whose findings were repaired. A third read the result and tried 25 `.env` files of its own; it found nothing to repair. Not tried: a real domain or certificate, a real rented machine, a real Cloudflare tunnel, a call through any of them, Windows, Mac, a real Podman, IPv6. Design: `docs/plans/2026-12-22-without-cloudflare.md`.
- Optional Tailcat private-access transport for supported desktop clients.
- Plugin package integrity/signing/scanning/audit machinery and runtime loading framework, with plugin mode opt-in.
- Local visual effects and sprite-sheet emote support.

## Experimental or incomplete

These exist in source or active development but must not be advertised as completed production guarantees.

### Multi-node / availability

The current-checkout [geographic workload observer correction](testing/ROOM_LOAD_HARNESS_2026-10-02.md)
passes 18 single-room and 24 many-room in-memory harness checks after reproducing four false-pass cases for
wrong-room events, repeated canonical IDs and altered message content. Future
canaries require exact room/content/identity and retained-history checks;
injected fixtures are labeled separately from network execution. A bounded
two-to-four-room canary validates combined resource budgets, correlated
cross-room traffic/history and shared identities, then drains all owned work.
Pacing cannot produce catch-up bursts after a stall. This is harness acceptance
only. No fresh physical workload, measured many-room/hot-room
capacity, traffic, regional-locality or failover result is claimed.

The October 2 [checkpoint availability proposal collector](architecture/CHECKPOINT_AVAILABILITY_PROPOSAL.md)
now checks actual applied membership and fresh byte receipts, with 84 passing
consensus-package checks and no failures. The proposal unit checks use synthetic
peer ACKs. A subsequent [genuine-producer socket contract](testing/geographic-2026-10-02/availability-producer2.json)
passed seven checks with no failures and unchanged source/static hashes; its
membership is applied through the durable Store API as a fixture, not committed
through a running Raft cluster. The collector does not commit an availability operation or grant any
quorum, full-instance or writer permission. A separate genuine-ciphertext local
three-process rehearsal passed transfer, copy loss, reseed and final restarted
listener receipt, with complete owned cleanup. This is not a physical retry:
the earlier Ronin final-restart failure remains unaccepted. Automatic Wabi
recovery, regional room ownership and production HA remain open.

The next [durable observation format](plans/2026-10-02-checkpoint-availability-control-format.md)
is now a development candidate in the shared checkout, adopted from the
preserved managed checkout. Its isolated focused consensus
package passed 95 tests with zero failures and nine ignored, including an actual
three-node opaque-payload commit with the third endpoint stopped, purged V2
snapshot catch-up with two returning-store/actor restarts, and six SIGKILL
transaction boundaries. A separately executed check passed positive V1
membership/snapshot startup and actual old-binary V2 format refusal before any
endpoint opened; canonical state and the persistent lock inode stayed intact.
The later [library-only regression](testing/geographic-2026-10-02/availability-control-lib6.json)
passed 69 checks with zero failures and four ignored on unchanged sources.
Its separately executed [preserved-reader extension](testing/geographic-2026-10-02/availability-control-v1-reader3.json)
also passed: the same actual V1 program reads a flat legacy command and stored
result, then refuses the V2 upgrade. These overlapping counts are not additive.
The [genuine encrypted Authority producer contract](testing/geographic-2026-10-02/availability-control-producer2.json)
subsequently passed seven checks with zero failures and one ignored on 5,173
unchanged inputs. It commits observations through real Raft, verifies a copied
peer's reconstructed ciphertext through inactive core replay, and exercises
corruption, reseed, majority and minority cases. The first failed fixture run is
preserved; its repair creates a fresh service after permanent shutdown, without
relaxing admission or quorum checks. This is local core-only evidence: no
production recovery API, writer activation, physical three-site acceptance or
full-instance failover follows from it. The
[guarded 19-file adoption](testing/geographic-2026-10-02/availability-control-root-adoption-1.json)
preserved the current root revision, nonowned source and dependency graph.
The [current-root consensus run](testing/geographic-2026-10-02/availability-control-root-consensus1.json)
now passed 95 tests with zero failures and nine ignored across five direct
result groups; doctests were excluded. Its separately executed
[actual preserved-reader gate](testing/geographic-2026-10-02/availability-control-root-v1-reader1.json)
also passed on the same 539 unchanged source/graph hashes. The actual old
program reads the flat legacy command/result, then refuses V2 before opening an
endpoint. The subsequent [current-root genuine producer](testing/geographic-2026-10-02/availability-control-root-producer1.json)
passed seven checks with zero failures and one ignored physical-export entry on
5,187 unchanged source/graph/static inputs. The real encrypted capture, Raft/Noise
faults and copied-peer inactive core bridge now pass on the combined graph.
Full enabled Office recovery acceptance and production recovery wiring remain pending.
The October 3 [configured recovery runtime](deployment/RECOVERY_CONTROL_RUNTIME.md)
is a locally accepted library and standalone node candidate for owning real control/material stores,
Raft, authenticated listeners and ingest/observation/shutdown jobs through
restart. Its [frozen package run](testing/geographic-2026-10-02/availability-control-root-runtime1.json)
compiled and passed 103 checks, zero failures and nine ignored entries across
six serial groups with 5,193 unchanged inputs. These overlapping package counts
include prior regressions. New synthetic-byte runtime and lifetime checks cover
restart, a two-voter historical commit, returning follower catch-up, preserved
lock/key inodes and real snapshot/blocked-IO drain. The normal Authority does
not start it by default. The later explicit `--recovery-node-config` entry point runs before
Authority initialization and requires private bounded local configuration,
preexisting identities and exactly three trusted voters. Its
[local standalone retry](testing/geographic-2026-10-02/recovery-node-root-standalone2.json)
compiled and passed six checks, zero failures and zero ignored entries across
two serial groups on 5,196 unchanged inputs. These cover four private-config
units and two actual-binary contracts, including three loopback processes
draining and reopening original keys/locks/enrollment. Other library suites and
doctests were excluded. The preserved first run failed two nonprivate test
fixtures before its contract ran; only fixture permissions changed for the
accepted retry. This is process lifecycle evidence, not physical-site or full
Wabi recovery. Neither candidate is deployed. The later material-library
owned-file ingestion primitive consumes and rewinds a trusted local archive
handle, checks private original metadata and exact signed bytes, and preserves
the independent path API guards. Its
[full unit group](testing/geographic-2026-10-02/checkpoint-file-root-library1.json)
passed 82 checks, zero failures and four ignored entries on 5,196 unchanged
inputs; these counts overlap the earlier library checks and include six new
units. Integration/server binaries and doctests were excluded. Caller path
provenance and async ownership remain explicit responsibilities; the expiry
test proves late-receipt refusal without guaranteeing arrival at the lane wait,
and race branches were inspected. The later trusted runtime File and pinned
source-directory adapters share signed binding/supervised IO, return the same
verified descriptor at offset zero and recheck original ownership. Their
[two-group acceptance](testing/geographic-2026-10-02/checkpoint-handle-root-libraries1.json)
compiled and passed 91 checks, zero failures and five ignored entries: full
consensus units 84/0/4 and filtered source-directory server units 7/0/1, including
six new checks. All 5,196 inputs and both compiled test programs stayed unchanged;
counts overlap earlier suites. Other 478 server units, snapshot CLI, integration
binaries and doctests were excluded. Synthetic signed bytes and deterministic
post-read mutation/expiry cut points do not establish a new direct File
cancellation/lost-root IO or concurrent race acceptance. Caller Ready/source
admission and pinned-directory/name ownership remain obligations through actual
ingestion. Those handle checks excluded configured Authority publication;
automatic original-operation restart reconciliation remained open. They add no
activation or full-instance readiness permission. The later private publication journal's
[isolated Ronin acceptance](testing/geographic-2026-10-02/publication-runtime-remote-results1.json.gz)
compiled the source4 candidate and passed **94 checks, zero failures and four
ignored entries**: consensus units 92/0/4 and runtime contracts 2/0/0 on 550
unchanged inputs. Counts overlap earlier suites. Original capture/manifest/
prepared-command persistence and same-operation resume are library capabilities;
the contracts use synthetic signed bytes and explicit test collector election.
The Authority integration was excluded from that earlier library run. Its
[five startup patches](testing/geographic-2026-10-02/publication-authority-startup-application1.json)
and separately reviewed [operator publication patch](testing/geographic-2026-10-02/publication-authority-operator-application1.json)
are applied and compiled, preserving payment changes, accepted library inputs
and authentication before bounded request reading/admission. The initial
[October 4 attempt](testing/geographic-2026-10-02/publication-authority-remote-acceptance1.json)
failed before configured startup because an idle Socket.IO sweep retained the
Authority. The fix now keeps weak idle ownership and retains strong ownership
through admitted sweep work; both exact lifetime regressions passed.

The default-off experimental Authority publisher in the
[tested source snapshot](testing/geographic-2026-10-02/publication-authority-source6.json) passed the
later [configured Ronin run](testing/geographic-2026-10-02/publication-authority-remote-acceptance7.json)
with **35 checks passed, zero failures and one ignored helper** on 20 frozen
source files: consensus publication units 10/0/0, server units 24/0/1 and the
genuine configured contract 1/0/0. These counts overlap earlier suites. The
contract uses genuine signed Ready exports and three encrypted loopback control
voters. It verifies synced original intent before HTTP 202, same-operation
historical retry across restart and without a live majority, fresh-operation
refusal on a follower or minority, explicit fence refusal, and a three-second
queued HTTP refusal that retains the original Authority and engine lock until
actual owned drain. Sources stayed unchanged, full evidence was saved, and the
[owned build workspace](testing/geographic-2026-10-02/publication-authority-remote-cleanup-actual7.json)
was removed under its original build lock. This is configured publication
acceptance, not deployment, whole-instance restore or automatic Authority
failover; readiness and writer permission remain false.

The subsequent pending inventory and normal-router scheduler in the frozen
[source7 snapshot](testing/geographic-2026-10-02/publication-authority-source7.json)
compiled and passed [38 checks, zero failures and two ignored helpers](testing/geographic-2026-10-02/publication-authority-remote-acceptance9.json).
The isolated original-intent child passed through its parent and is not counted
again. Intent synchronized in the same runtime before router attachment was
automatically reconciled with matching follower state and original IDs/bytes/
locks. Repeated attachment retained the same task; queued closure and repeated
shutdown preserved owned drain. Run 9 evidence and locked cleanup are saved.

The later [adopted test-only crash fixture](testing/geographic-2026-10-02/publication-authority-genuine-crash-adoption4.json)
in the [source9 snapshot](testing/geographic-2026-10-02/publication-authority-source9.json)
passed [39 checks, zero failures and three ignored helpers](testing/geographic-2026-10-02/publication-authority-remote-run-actual10.json).
Counts overlap run 9; nested child checks are not added again. One actual
collector was killed with SIGKILL after its synced local Capture intent and
before router attachment or HTTP 202, while two control voters survived in the
parent process. Reopening the original collector as a follower preserved the
application message, source/archive/journal bytes and advisory lock inodes;
an actual surviving control leader was observed and publication refused with
HTTP 503. Full saved evidence was independently verified; the original locked
build workspace cleanup receipt records 3.77 GB removed. The [explicit host-slot release](testing/geographic-2026-10-02/publication-authority-office-push-slot-release10.json)
confirms fresh absence of the original root and 741 process identities, plus
archival and removal of five owned local helpers. Office's reserved successor
remains subject to its separate source, dependency and runner gates.

Local work inventory is not live-quorum evidence. Manifest/Prepared crash cuts,
permanent source or host loss, successful replacement Authority activation,
physical uplinks, full-instance restore and every-path writer/key fencing
remain unproven. The false complete-instance readiness and canonical-writer
flags are gate labels, not proof of engine-wide permissions. This adds no
deployment or production HA claim.

The October 3 [peer candidate job](deployment/CHECKPOINT_PEER_CANDIDATES.md)
has default-off Linux runtime. Its repaired [frozen local run](testing/geographic-2026-10-02/availability-control-root-peer2.json)
compiled and passed 11 checks, zero failures and one ignored physical-export
entry, with 5,189 unchanged inputs. This covers genuine peer retrieval,
private inactive-lock preservation, busy/refusal/healthy retry, shutdown drain,
cleanup-failure admission closure and refusal of unresolved scratch on restart.
The first publication failure and both exact source snapshots remain preserved;
constructor deadline, worker panic and mid-publication crash faults are not all
individually exercised. It retrieves an already published peer copy of a local
Ready capture and retains a private inactive/fenced core candidate. Automatic
capture publication, production consensus ownership, writer permission and
recovery after loss of the current Authority are still unimplemented.
The later [saved Office state rerun](testing/OFFICE_SAVED_STATE_RECOVERY_2026-10-03.md)
passes 11 checks with zero failures and one ignored entry on 5,190 unchanged
inputs. Real source HTTP documents/sheets/native deck edits, grants/revocation,
review/protection, capability switches and presentation records survive genuine
capture and approved-peer retrieval: all five inactive workspace rows and three
decoded artifact contents match with both guards/lock inode intact. Both
capabilities are enabled at capture. The source router replacement checks lost
controller behavior on the same engine, not a recovered process. Restored API
permissions, external Office services and complete instance recovery remain open.
Deployment has not happened; these checks do not certify full recovery or writer
activation.

- **Experimental recovery coordination candidate:** October 1 adds the isolated `wabi-consensus` crate with pinned OpenRaft/redb, private transactional storage and durable idempotent ownership intents. The expanded local run passes 39 checks: the original durable foundation plus fixed-roster authenticated encrypted TCP, separate-process kill/restart, minority refusal/heal, purged snapshot catch-up, private create-only node bootstrap and timing/configuration bounds. The Python process/control helpers separately pass on Ronin and Iyoku. A later [local opaque-byte store](testing/RECOVERY_MATERIAL_2026-10-01.md) adds 11 passing material checks, including eight process-kill publication cases. The package rerun passes 50 checks after a preserved existing leader-selection failure; recovery bytes are not yet transported or quorum-certified, and source/encryption/inactive-state verification remain unwired. Every outcome sets `canonical_writer_permitted = false`; the Authority has no activation wiring. A later three-computer encrypted trial passes four exact durable operations and each owned worker's kill/restart/majority-write/catch-up with complete cleanup; existing Iyoku private port 3000 was used without firewall changes. A further owned-proxy physical trial passes minority no-ACK/heal and actual purged metadata snapshot catch-up with 32 accepted operations, second restart and cleanup. Dynamic enrollment/revocation/rotation, whole-host/Wabi fault tests, complete recovery and every-path publication/encryption fencing remain open. This is not independently audited transport or production HA. See [original durable acceptance](testing/DURABLE_CONSENSUS_2026-10-01.md), [expanded local acceptance and limits](testing/ENCRYPTED_RECOVERY_RPC_2026-10-01.md) [scoped physical acceptance](testing/PHYSICAL_ENCRYPTED_RECOVERY_RPC_2026-10-01.md) and [writer integration contract](architecture/GEOGRAPHIC_WRITER_AUTHORITY.md).

- **Inactive core verifier candidate:** October 1 selected checks add independent complete-history replay without starting a writer, authenticated source-archive/header and whole-root inventory comparison, active-key continuity, and canonical upload bytes/denials. Eight engine tests and one live V2 integration with negative cases pass. Separate real operator captures produced matching inactive verification on dotRonin, Ronin and Iyoku; both live guards stayed intact and owned scratch was removed. This restricted core profile refuses detected enabled Lore/plugins/external blacklist and incomplete history, keeps `fullInstanceReady: false`, and does not complete enabled-instance inventory, promotion or failover. A later frozen [security workspace acceptance](testing/security-2026-10-01/acceptance.json) explicitly passed all 36 snapshot-wrapper checks; its earlier interrupted build remains historical evidence. See [the exact evidence and limits](testing/INACTIVE_CORE_VERIFY_2026-10-01.md).

- **Workspace parent admission — current worktree:** the shared database/adapter catalog covers all 22 saved Wiki, Forum, incident, gallery and project-task/run event types. Before preparation, the sequencer decodes the existing payload and binds its actual parent to the stream and owner condition; placed rooms refuse missing or unrelated conditions. Placement and workspace mutations require separate commands, so queued writes observe applied ownership. Historical replay and durable record layouts are unchanged; unplaced legacy rooms retain single-Authority compatibility. See [operator contract](deployment/WORKSPACE_ROOM_ADMISSION.md). This does not complete other internal/live admission, distributed leases, independent room owners, routing or failover.

- **Engine writer identity — current worktree:** the Authority and stopped placement backfill now select their node ID before WabiDB opens. The engine retains an immutable runtime ID and supplies it to the sequencer; the adapter reads that value instead of maintaining a separately mutable copy. Every provided owner condition must match both this local ID and the placement owner/epoch, so a caller cannot claim a remote room's recorded identity to write here. Default embedding still uses `node-1`; custom embedding uses an identity-aware opener, and the old builder is only an assertion. No durable record layout or historical replay rule changes. See [operator contract](deployment/NODE_RUNTIME_IDENTITY.md). This is operator configuration, not authenticated node enrollment, a distributed lease, complete room-write admission, routing or failover.

- **Messages in a SQLite read model — PR 334, merged (5131fca), in the live version:** the messages projection is stored in `wabidb/projections/read-model.sqlite3` instead of memory and `snapshot.json`; every other projection is unchanged (ADR-0001, Task 3.5.1). The file is derived from the log, is not encrypted and has mode 0600 (tests: `tests::read_model_messages::deleting_the_read_model_file_changes_no_read`, `tests::read_model_messages::the_read_model_file_is_owner_only_and_messages_leave_the_snapshot`). The engine rebuilds it from the log when it is missing, from another build or damaged, and refuses to start, changing nothing, when the log ends below a saved projection (tests: `tests::read_model_messages::a_read_model_of_another_generation_is_rebuilt_from_the_log`, `tests::read_model_messages::a_log_shorter_than_the_checkpoint_is_never_rebuilt_from`). A directory that was kept over a log shorter than its checkpoint is recorded in `global/incomplete-log.json` and never rebuilt from its log afterwards (test: `tests::read_model_messages::a_directory_recorded_as_incomplete_never_rebuilds_from_its_log`). Directories written before this change are not supported (wipe and start fresh); see `docs/deployment/BACKUP_AND_RECOVERY.md`, "Version compatibility". A rebuild rebuilds only the messages: every other projection loads from the snapshot as before. Not established: behaviour on a long-lived real data directory, real power loss, Windows, and rebuild time on a large server (the rebuild is one transaction; ADR-0001 asked for batched replay). The lookup by message ID described in the next entry is now an SQL index of this file, with no startup migration.
- **Channels in the SQLite read model — PR 343, merged (72a4060), in the live version:** the channels projection is stored in the `channels` table of the same file and is no longer in `snapshot.json`; schema version and read-model generation are 2 (ADR-0001). Deleting the file, or a file of another generation, changes no channel read after the rebuild (tests: `tests::read_model_channels::deleting_the_read_model_file_changes_no_channel_read`, `tests::read_model_channels::a_read_model_of_another_generation_is_rebuilt_and_channel_reads_are_unchanged`); a commit's channel rows and its `applied_commit_seq` become visible together, also across a process crash (tests: `tests::read_model_channels::a_commits_channel_rows_and_its_applied_commit_seq_become_visible_together`, `tests::power_loss::crash_after_a_channel_commit_keeps_its_rows_and_watermark_together`). Two behaviour changes: a channel row created by an update now has creation time 0 instead of the clock at replay time (replay must be deterministic), and room placement skips its "channel created in the same commit" check for commits the read model already holds during startup replay (otherwise a restart after creating and deleting a placed channel refused a healthy directory: `tests::read_model_channels::a_read_model_ahead_of_the_snapshot_replays_placements_of_deleted_channels`). Directories written before this change are not supported (wipe and start fresh). Not established: the same as for the messages entry above.
- **Channel members in the SQLite read model — Task 3.5.3, merged, in the live version:** the channel_members projection (members and each channel's membership revision) is stored in the `channel_members` and `channel_membership_versions` tables of the same file and is no longer in `snapshot.json`; schema version and read-model generation are 3 (ADR-0001). Deleting the file, or a file of another generation, changes no membership read, including the channels a member is listed in after the join with the channels table (tests: `tests::read_model_channel_members::deleting_the_read_model_file_changes_no_member_read`, `tests::read_model_channel_members::a_read_model_of_another_generation_is_rebuilt_and_member_reads_are_unchanged`); a commit's member rows and its `applied_commit_seq` become visible together, also across a process crash (tests: `tests::read_model_channel_members::a_commits_member_rows_and_its_applied_commit_seq_become_visible_together`, `tests::power_loss::crash_after_a_member_commit_keeps_its_rows_and_watermark_together`). The user deletion projection, which stays in memory, removes the user's memberships from the read model; during startup replay that part follows the read model's watermark, and a rebuild applies only that part (tests: `tests::read_model_channel_members::replay_does_not_reapply_membership_changes_the_read_model_already_holds`, `tests::power_loss::crash_between_read_model_sync_and_snapshot_keeps_members`). The open-time repair for snapshots from before `channel_member_removed` was handled is removed. Server reads of membership now see only committed commits. Directories written before this change are not supported (wipe and start fresh). Measured on an in-memory store (`benches/projection_read.rs`, 10,000 members): one member lookup about 163 ns before and 516 ns after; listing a 100-member channel about 8.5 µs before and 15.2 µs after. Not measured on the file-backed store or under concurrent writes. Not established: the same as for the messages entry above.

- **Message parent admission — current worktree:** new durable create/edit/delete, channel clear and reaction events now bind their owner condition to the actual message parent and expected stream. Placed rooms refuse a missing or unrelated condition before durability; queued creates retain their accepted parent within ordinary group commits. Placement changes and these message writes require separate commands. ID-only adapter reads use the derived `message_by_id_v1` pointer index, rebuilt from older snapshots at startup without changing durable message encodings. Legacy duplicate IDs remain in their scoped rooms and fail ambiguous ID-only access. Startup validates all primary message rows and existing pointers, adding startup time and temporary memory proportional to history; large-community capacity remains unmeasured. See [evidence and boundaries](testing/ROOM_PLACEMENT_FOUNDATION_2026-09-28.md) and [operator guidance](deployment/MESSAGE_ID_LOOKUP.md). The separately described runtime identity check does not establish a distributed lease or finish live admission, regional routing or failover.

- **Room placement foundation:** `WABI_NODE_ID` now accepts a bounded operator-assigned Authority ID, defaulting to `node-1`. WabiDB stores versioned room owner/replica IDs and contiguous epochs. New ordinary channels and private conversations [commit an epoch-one local placement atomically with channel creation](testing/ROOM_PLACEMENT_FOUNDATION_2026-09-28.md); reopening a deleted DM increments its retained epoch. The sequencer checks local placement commands before durability and isolates them from adjacent group-commit windows; a queued duplicate epoch was refused without a durable entry. A [stopped-Authority backfill](deployment/ROOM_PLACEMENT_BACKFILL.md) can assign legacy active rooms and retained direct-call scopes to the same local node in bounded batches. Focused checks covered malformed/duplicate IDs, stream and epoch rejection, replay recovery, backfill preview/apply/reopen, and refusal of tested chat/channel mutations when the recorded owner differs from the local node. A Live-room REST send returned 409 without entering the session cache, and a stale-owner sequencer rejection maps to HTTP 409. Selected durable chat, channel, group-membership, Wiki, Forum, incident, gallery, project-task, album, whiteboard-document, persisted call-state and channel-scoped upload publication writes now recheck their observed owner and epoch at the sequencer boundary; a queued stale write is refused before durability. Call events additionally require the actual stored session parent and expected stream; isolated call creation refuses a queued same-ID parent change before durability, and a disposable event-replay check preserved the accepted parent. Standalone direct calls now use a separate canonical placement ID, commit initial placement with call creation, and join the stopped migration for retained active/ended sessions; their stored/public scope and DM chat identity stay unchanged. Live media admission is outside this result. Live session-only work and other internal writers still lack complete atomic admission, and there is no route to a second owner. Upload staging/JSON metadata may remain after a late owner rejection. Album access and parent-room lookup now use a derived ID index, rebuilt and saved from older snapshots at startup without changing durable album records; no large-album capacity result is established. Gate D and per-room failover remain open.
- **Regional cache policy follow-up:** an Anchor now requires the Authority's current HEAD response to allow revalidated caching before it serves a stored upload. If the policy is absent or contains `no-store`, the Anchor evicts its copy and forwards the GET; a client's `no-store` request also bypasses caching. [Seventeen focused Anchor checks](testing/REGIONAL_UPLOAD_CACHE_2026-09-27.md) passed with local listener permission, including a live policy change, and the real Authority/Anchor upload contract passed again. Upload URLs remain capability URLs without a per-member file ACL; this is a cache-control boundary, not a privacy certification or a three-network capacity result.
- **Trusted helper-node registry:** operator pairing fixes a helper's granted capabilities; its heartbeat can no longer claim `Standby`, `Backup` or another ungranted role. The Authority now rejects a damaged/unreadable `node_registry.json` at startup, saves it by private atomic replacement on Unix, and does not publish in-memory node changes when a save fails. [Ten focused registry checks and a server-binary check](testing/TRUSTED_HELPER_REGISTRY_2026-09-28.md) passed. This protects the helper trust boundary and does not create voting nodes, a writer lease, a recoverable standby or automatic failover. See [network operations](NETWORKING.md#trusted-helper-pairing).
- **Regional Anchor role:** the current working tree streams HTTP and forwards WebSocket upgrades. A [three-process loopback preflight](testing/THREE_SITE_ACCESS_PREFLIGHT_2026-09-27.md) checked two Anchors reaching one Authority, independent Anchor loss, expected 503 after Authority loss, Engine.IO polling, Socket.IO WebSocket connection and close-code/reason forwarding in both directions. A separate [real Authority plus two-Anchor disposable run](testing/THREE_SITE_REAL_AUTHORITY_PREFLIGHT_2026-09-27.md) passed two-site sign-in, polling and WebSocket, bidirectional cross-Anchor live and durable messages, resumable upload, cache miss/hit, a surviving write after one Anchor stops, and the expected API/cached-file 503 after Authority loss. A [three-computer Tailscale field check](testing/THREE_SITE_FIELD_2026-09-27.md) repeated the real-process flow; HTTP client probes running on Ronin and Iyoku read history and wrote messages visible at the other site. The operator confirmed iRonin later returned to Iyoku's network, so that metered follow-up had only two observed public egresses. After iRonin moved again, a [fresh three-site run](testing/THREE_SITE_FIELD_2026-09-28.md) observed three distinct uplinks and passed authenticated WebSocket sends from client processes on Ronin and Iyoku, with accepted/delivered IDs matching durable cross-site history. It repeated the scoped static/cache byte measurements. An [October 1 three-uplink bounded field run](testing/THREE_SITE_FIELD_2026-10-01.md) reused the exact frozen September 30 build after dotRonin recovered: six clients acknowledged twenty messages with 120/120 deliveries and zero duplicate or mismatched IDs; both remote-origin authenticated probes passed. Temporary copies on both remotes and locally were removed. This is a canary, not capacity or Authority recovery evidence. Full Gate A desktop/media acceptance remains open. An opt-in bounded RAM cache now serves eligible canonical uploads after a fresh Authority HEAD check and digest verification; a [real Authority-to-Anchor loopback check](testing/REGIONAL_UPLOAD_CACHE_2026-09-27.md) covered cache fill, hit and revocation. Upload HEAD and conditional GET recheck revocation; authenticated whiteboard files use `no-store`; and the service worker no longer keeps a stale offline copy of revocable uploads or whiteboard files. A disposable loopback meter first confirmed that a repeat cache hit avoids retransmitting the file, while still making an Authority HEAD request. Anchors also serve matching embedded versioned app assets locally; a [real three-process loopback check](testing/THREE_SITE_REAL_AUTHORITY_PREFLIGHT_2026-09-27.md) compared a 28,424-byte chunk byte-for-byte at both Anchors, with no Authority request for that asset, and a focused test forwarded missing versions upstream. The metered three-computer follow-up counted zero upstream bytes for that asset at both Anchors and 263,175 Authority-to-Anchor bytes for a 262,144-byte equipment cache miss versus 504 bytes for a hit. These are scoped TCP measurements; whole-interface and sustained bandwidth results remain open. The upload URL itself remains the access path, without a per-member file ACL. Public Anchor health no longer discloses the configured Authority URL. Infrastructure now probes the selected endpoint's local role separately from Authority-owned network measurements and helper heartbeats; the role probe has focused unit coverage and an Anchor CORS header assertion, but no physical desktop acceptance yet. Anchor requires HTTPS for public Authority upstreams, with an explicit private-IP HTTP opt-in for protected links. Same-desktop, long-lived session, media and full bandwidth acceptance remain open; Anchor still forwards canonical chat/API work to the Authority and does not make conversations local or provide failover. See [cache operations](deployment/REGIONAL_UPLOAD_CACHE.md).
- **Community entry-point candidate:** the working tree can publish an owner-approved signed list of Authority/Anchor URLs through a Server Center editor or API, derive a stable public community ID from the WabiDB root key, and pin the roster in the client. The owner editor requests a fresh password proof and verifies the published signature; it does not probe endpoint reachability. A legacy file roster is imported once; subsequent owner updates are ordered WabiDB events. A [disposable two-process check](testing/DB_REPLICA_PROCESS_2026-09-27.md) copied a later roster event to a fenced development receiver, and a local restart check preferred the database over a stale/damaged legacy file. Registered sessions can be carried only to exact listed HTTPS URLs. The old unsigned reconnect-candidate path no longer carries tokens. The desktop Tailcat path now probes and restores its temporary local proxy, but still requires sign-in at that address; it has no signed peer binding for token carry. This has focused code-level and local visual verification, not a three-network acceptance run. Plain HTTP private addresses require manual sign-in; local client state remains URL-scoped. The roster does not elect a writer, make a whole instance recoverable or make an Anchor available after Authority loss. See [entry-point operations](deployment/COMMUNITY_ENTRY_POINTS.md) and the [Tailcat switch check](testing/TAILCAT_ENTRY_SWITCH_2026-09-26.md).
- **Client reconnect order:** a focused [roster rotation check](testing/CLIENT_ENTRY_POINT_ROTATION_2026-09-27.md) found that retries could alternate between two sites while leaving another approved site untried. The working-tree client now keeps roster order and the check visits all three HTTPS sites, skips private HTTP credential carry, and aborts after a session or endpoint change. It is code-level evidence only; Ronin/Iyoku application reconnect, URL-scoped offline work, and live Authority loss remain unproven.
- **Experimental signed checkpoint candidate:** October 2 adds a strict community-key source-context consumer and separate versioned checkpoint byte store/chunker. The [local consensus package acceptance](testing/geographic-2026-10-02/source-context-consensus-acceptance.json) passes 64 checks with no failures, including signature/encoding refusal, deadline expiry, persistent lock ownership and process-kill publication checks. Allocation knowledge stays explicitly unknown; local byte receipts grant no source-role, encryption/replay, quorum, full-instance or writer permission. The separately approved default-off server signer/private source-context route passes [focused default server checks](testing/geographic-2026-10-02/producer-focused-acceptance.json): three unit checks and sixteen real capture/archive/boundary integration checks, including actual Authority reconstruction with the same community and lock inode. The incomplete shared notification hooks were removed without dependency additions. The [combined frozen workspace acceptance](testing/geographic-2026-10-02/producer-workspace-acceptance.json) passed 2,663 checks with no failures, 15 ignored entries and unchanged source/build hashes. External ignored fixtures and UI rendering are not claimed accepted. Existing V2/archive/job formats are preserved. A subsequent Linux-only opt-in byte-RPC candidate passes the whole consensus package (73 checks) and six actual producer/operator integration checks, including multi-chunk encrypted copy loss and reseeding over authenticated loopback sockets. Its [fresh frozen workspace](testing/geographic-2026-10-02/byte-rpc-workspace-acceptance.json) passed 2,673 checks with zero failures and 15 ignored entries; all recorded source/build hashes remained unchanged. Complete physical acceptance remains pending: a [three-computer ciphertext trial](testing/PHYSICAL_CHECKPOINT_BYTES_2026-10-02.md) copied the genuine archive to Ronin and Iyoku and reseeded a lost Ronin copy from Iyoku, but its final restarted-listener check failed. All three test roots were cleaned; the bounded readiness retry has not executed. The earlier independent metadata review does not cover this new byte-RPC code. The ordinary Authority does not automatically enable this library service. Committed required-byte majority, actual inactive-state bridge and automatic Wabi recovery remain open; earlier security acceptance certifies its historical frozen snapshot only. See [the integration plan](plans/2026-10-01-recovery-material-integration.md) and [operator controls](deployment/OPERATOR_CHECKPOINT_CONTROL.md).
- **WabiDB network replication:** a [disposable fenced-engine check](testing/FENCED_REPLICATION_2026-09-27.md) validates, durably appends and applies pushed commits to live projections, including corruption rejection and restart replay. Separate [two-process loopback checks](testing/DB_REPLICA_PROCESS_2026-09-27.md) show applied-position-based catch-up after receiver restart and catch-up from an encrypted stopped-instance baseline. Later community roster, upload revocation and upload publication records reached the fenced receiver. With both upload trees configured, the sender transferred a later file in bounded chunks after database catch-up, and the receiver verified its SHA-256 before publication. The receiver also removed revoked baseline bytes after applying the denial and on restart; its cleanup position is reported separately. An additional opt-in, bounded [sidecar copy lane](deployment/EXPERIMENTAL_DB_REPLICA.md) transferred a later notes change without a new WabiDB commit, removed that file after source deletion, and copied the upload registry in the same disposable process check. It has a fixed allowlist and verified hashes, but no shared database/sidecar checkpoint, completeness watermark or safe promotion. A same-key but divergent commit-prefix fixture is refused before catch-up. Each push carries a target commit-index prefix fingerprint, and a process check rejects a batch that skips an earlier committed entry before applying it; legitimate numeric sequence gaps remain allowed. A [transport integrity check](testing/REPLICATION_TRANSPORT_INTEGRITY_2026-09-27.md) now rejects malformed pull hashes rather than silently zeroing/dropping them, refuses missing or unsafe source segments before push, and reads a shared segment once per batch; the five two-process contract tests still pass. The current sender does not use pull for catch-up. A [two-network field check](testing/REMOTE_FENCED_REPLICA_2026-09-27.md) then moved a disposable stopped baseline from Iyoku to Ronin; with Iyoku's Authority running again, Ronin's fenced receiver advanced from applied/indexed commit 19 to 21 and copied a 4,096-byte later upload with a matching SHA-256 hash. It still reported `fullInstanceReady: false`; the field run did not establish a sidecar checkpoint or promotion. Sync requires the experimental switch and token; the sender checks root-key fingerprint, commit-index prefix and receiver fence, and a writable engine rejects peer ingestion. A [stopped source/passive fixture comparison](testing/REPLICA_STATE_COMPARISON_2026-09-27.md) then found no one-sided data files after live catch-up; its only different file bytes were a derived projection snapshot whose decoded, order-normalized state matched at watermark 19. The development receiver now handles SIGTERM/Ctrl-C cleanly, and a focused process test found its checkpoint and released lock after exit. This remains incomplete whole-instance replication: unregistered uploads, other state outside the sidecar allowlist, deletion-safe retention, sustained convergence and safe writer/failover semantics are not proven. Network replication remains experimental and disabled by default.
- **Session revocation recovery:** the current worktree uses bounded ordered WabiDB deltas for individual-token denials, account/global issue-time floors, current-session exemptions and imported legacy user denials. Startup imports the old JSON file before serving, refuses invalid legacy denial state and resumes an interrupted batch import; a canonical initialization marker makes later stale files non-authoritative. Sequencer preflight refuses stale floors before preparation, and HTTP/live callers now handle failed persistence instead of acknowledging it. A [focused local contract](testing/SESSION_REVOCATION_RECOVERY_2026-09-28.md) covers a fenced receiver and event replay. This is one recovery component; other sidecars, remaining compound operation boundaries, complete checkpoints and distributed fencing remain open. Code state and code-based ownership recovery now have the separate working-tree contract below. Older binaries can read stale denial state after rollback; see [operator guidance](deployment/SESSION_REVOCATION_RECOVERY.md).
- **Code-based account recovery candidate:** recovery-code hashes and consumed-code records now enter bounded ordered WabiDB events after one-time strict legacy import. Code-based recovery spends the code, restores its existing bound account as owner and advances global session revocation in one event/commit. New issuance rechecks the canonical current owner at preparation; stale issuance and code reuse are refused. Owned workers preserve committed publication through cancelled requests. Ordinary ownership assignment also waits for durability and checks a transfer's expected owner. Other ownership/password workflows retain separate writes. See [operator guidance](deployment/ACCOUNT_RECOVERY_STATE.md) and [focused evidence](testing/ACCOUNT_RECOVERY_STATE_2026-09-28.md). Complete-instance checkpointing, unavailable-host promotion and distributed failover remain open; matching readers are required for recovery or rollback.
- **Runtime operation pause foundation:** the current worktree drains participating HTTP handlers, 89 asynchronous Socket.IO callbacks, owned account publication and several background mutation passes through a shared local gate. Nested work shares its lease, and admitted owned work retains it after client cancellation. This is one checkpoint prerequisite; arbitrary direct engine/plugin/external writers and complete database/file coordination remain open. The separate opt-in core exporter uses this gate; no complete-instance readiness verdict or promotion is enabled. See [the coordination contract](deployment/RUNTIME_OPERATION_PAUSE.md) and [focused evidence](testing/RUNTIME_OPERATION_PAUSE_2026-09-28.md).
- **Coordinated checkpoint boundary candidate:** application drain now pairs with local database commit and inbound-ingestion guards, indexed/applied prefix agreement and the projection snapshot writer held through synchronous copying. The blocking task owns its guards after caller cancellation. Interrupted admitted work vetoes a later checkpoint. This is a local ordering component; whole-instance validation, operator/plugin/external inventory, unavailable-host promotion and distributed fencing remain open. See [the boundary contract](deployment/CHECKPOINT_BOUNDARY.md) and [focused evidence](testing/CHECKPOINT_BOUNDARY_2026-09-28.md).
- **Encrypted live core archive candidate:** an internal export method now consumes that boundary and streams whole data/uploads roots into age ciphertext with bounded enumeration/copying, per-file hashes and a protected inventory footer. Unknown regular files and empty directories are included; five runtime coordination paths are omitted (older three-path V2 headers remain readable) and the actual running signing/bootstrap keys replace absent or stale persisted key files. The protected header records resolved server configuration and applied-prefix/key continuity. V2 restores always remain inactive and writer-fenced, even without the passive CLI flag; stopped-move activation refuses them. External blacklist and enabled Lore are refused. [Forty-five selected local checks](testing/LIVE_CHECKPOINT_ARCHIVE_2026-09-28.md) passed, including an authenticated opaque-inbox send/fetch and inactive CLI restore, corruption/refusal cases and stopped-backup/boundary regressions. The opt-in [local operator control](deployment/OPERATOR_CHECKPOINT_CONTROL.md) now starts one owned job, exposes safe receipts/status outside admission, checks storage headroom, and recovers interrupted job records. Bounded restore/inbox transfer accepts a separately trusted source digest, limits extraction and cleans owned interrupted staging. [Fifty-six selected Rust checks plus three harness checks](testing/GEOGRAPHIC_CHECKPOINT_ACCEPTANCE_2026-09-30.md) passed on September 30. This remains working-tree core recovery work; no complete-instance readiness verdict or promotion is available. Operator/plugin/external inventory, comprehensive recovery validation, distributed fencing and failover remain open. See [the archive contract](deployment/LIVE_CHECKPOINT_ARCHIVE.md).
- **Stopped-instance recovery and warm standby:** the current working tree has a source-backed [instance inventory](architecture/INSTANCE_RECOVERY_INVENTORY.md), an offline age-encrypted [snapshot/restore tool](deployment/BACKUP_AND_RECOVERY.md#candidate-encrypted-stopped-instance-tool), and a [disposable rehearsal](testing/INSTANCE_RECOVERY_2026-09-26.md) that compared all 19 fixture data/upload files by path, size, and hash, then read the encrypted restore through the Authority API. A separate [encrypted instance inbox](deployment/ENCRYPTED_INSTANCE_INBOX.md) streams an immutable ciphertext copy to another process and returns a hash-checked download; its [loopback contract check](testing/ENCRYPTED_INSTANCE_INBOX_2026-09-27.md) exported, transferred, fetched and restored a disposable data/uploads fixture. A passive restore mode now installs a durable WabiDB writer fence before publishing the restored tree, with a focused restore test. That earlier backup rehearsal did not test hosted data, optional external stores, a second physical host, or a running-server snapshot. WabiDB has a [tested durable local sequencer fence](testing/LOCAL_WRITER_FENCE_2026-09-26.md) that rejects later canonical commits after in-flight application and survives restart. For a planned stopped move, the old tree is fenced before export; the guarded restore requires that archived fence, stays inactive, and refuses to start until `activate-restored` verifies a receipt bound to that encrypted archive. The [disposable controlled-move check](testing/CONTROLLED_MOVE_RECEIPT_2026-09-27.md) covers this path and now also reseeds the retired machine as a fenced passive copy from the new Authority's later stopped state; both old and reseeded trees refuse full Authority startup. A later [two-network field run](testing/REMOTE_CONTROLLED_MOVE_2026-09-27.md) moved the disposable stopped Authority from Iyoku to Ronin, kept the community ID, session, history and upload bytes, accepted a new write, and reseeded Iyoku as a fenced passive copy whose 30 durable file hashes matched Ronin. iRonin and Iyoku were on one network, so this was not a three-site pilot. The receipt is a workflow guard, not remote attestation. A plain restore remains available for isolated backup inspection and separately controlled recovery, so operators must not start both copies. Since build round 8c3 (in `main` and live since 22 December) a plain restore writes a new sign-in key and signs everyone out at the restored copy's first start, and a passive restore holds no key until the operator copies it by hand before `activate-passive`; see [Backup and Recovery](deployment/BACKUP_AND_RECOVERY.md). This is not a distributed lease or promotion while the old host is unreachable. The encrypted standby envelope receiver refuses replacement of a stored snapshot ID, but a production-safe live-state exporter/importer/promotion path does not exist. Automatic failover/election is intentionally disabled.
- **Planned-move process preflight:** an optional [Authority plus two-Anchor loopback run](testing/THREE_SITE_REAL_AUTHORITY_PREFLIGHT_2026-09-27.md#planned-stopped-move-through-a-known-anchor-url) exercised encrypted stopped export, guarded restore, receipt activation and a replacement Authority behind the same Anchor URL. It retained a member session, community ID, signed roster, history and upload bytes, accepted a new write and roster update, and refused the old Authority's restart. The disposable run needed to clear a verified stale WabiDB PID lock after clean shutdown. A later [two-network field run](testing/REMOTE_CONTROLLED_MOVE_2026-09-27.md) repeated the planned move and passive reseed on Iyoku and Ronin. Neither run proves unavailable-host failover, an independent three-network pilot or live regional service.
- **Controlled passive move candidate:** `wabi-instance-snapshot` now has `seal-passive-move` and `activate-passive` for a stopped, fenced old Authority and a stopped passive copy whose complete configured data/uploads trees match. The receipt includes an order-normalized projection snapshot and is a workflow guard using the shared persisted root key, not remote attestation. Thirteen focused snapshot-tool tests passed. A [disposable real-process loopback run](testing/CONTROLLED_PASSIVE_MOVE_2026-09-27.md) caught up a fenced receiver to commit 19, copied a later 4,096-byte upload, removed only its empty receiver staging directory, fenced the old writer, activated the matched copy, retained community/session/history/upload reads through the same Anchor URL, accepted a new write and refused old-writer startup. The receiver still reported `fullInstanceReady: false` before the controlled stop. This is one planned stopped boundary on one computer, not a complete live checkpoint, automatic election, unreachable-host recovery, external-store proof or a physical three-site pass.
- **Controlled passive move deletion follow-up:** a later [single-computer process run](testing/CONTROLLED_PASSIVE_MOVE_2026-09-27.md) waited for the source's post-revocation commit position, then verified that the fenced receiver had applied and pruned through it before activation. After the guarded move, the deleted message stayed absent and a revoked 4,096-byte upload remained HTTP 410; the passive upload bytes were gone. A focused Socket.IO regression check also confirmed that a failed durable delete reports an error and leaves the session copy visible. These are current-view and configured-tree checks, not secure erasure, complete retention coverage or a three-network result.
- **Channel-wide history clear:** the earlier Socket.IO action had only dropped its session cache because the persistent store used a no-op default. The working tree now commits a `channel_messages_cleared` event, tombstones the channel's then-visible durable messages in the messages projection, and reports an error without clearing the live view if persistence fails. The UI says that backups, older storage and attachments can retain copies. It now requires live confirmation; new offline clears are rejected and older pending queued clears fail for review instead of replaying. A focused failure/success check passed, and a [later loopback passive-move run](testing/CONTROLLED_PASSIVE_MOVE_2026-09-27.md) kept a cleared channel empty after receiver catch-up and activation at commit 27. The projection pass can be expensive for large rooms, and neither secure erasure nor large-room throughput is proven. Older binaries do not understand the event.
- **Timed-expiry passive-move canary:** a later [single-computer process run](testing/CONTROLLED_PASSIVE_MOVE_2026-09-27.md) observed a five-second message disappear from source REST history, waited for the fenced receiver to reach the source's later commit position, and found that channel still empty after guarded activation at commit 32. This covers one short expiry fixture, not all retention modes, backlog behavior, raw-history erasure or a remote move.
- **Upload revocation recovery:** the current working tree refuses malformed `upload_registry.json` at startup, also refuses a missing registry when uploads already exist (while allowing an empty upload staging directory on fresh boot), and reports persistence failures instead of falsely confirming a revocation. New bytes are staged until their registry entry and an immutable WabiDB publication record with size and SHA-256 are durable; the whiteboard-specific file route honors revocations. Resumable chunks serialize per upload, must append within the declared size, and have an 8 MiB request limit. Completion checks the bytes on disk before syncing the file and, on Unix, the public directory entry. A [disposable local check](testing/UPLOAD_REVOCATION_RECOVERY_2026-09-27.md) covers atomic save, failed save/retry, reload, staging, the missing-registry startup guard and the upload route's size/offset behavior. Revocation decisions enter ordered WabiDB events; a fenced development receiver applied one after a stopped baseline, removed the matching passive file, and startup can repair a stale local registry. New publication records and explicitly enabled verified byte copying cross the experimental replication path. A stale registry can regain canonical entries at Authority startup only after the matching nonrevoked files are present and hash-checked. Older uploads lack canonical publication records until explicitly backfilled; an opt-in sidecar lane can copy the registry but has no shared ordering boundary with the database or upload files. Deletion from the active and configured passive upload trees does not securely erase caches, backups or historic raw stores.
- **Upload publication crash recovery:** a focused Authority restart check covers the gap after `upload_published_v1` commits but before the private staging file reaches its final path. Startup can finish both direct and resumable uploads only when the staged file matches the canonical size and SHA-256; changed bytes refuse startup and an uncommitted staged file remains private. The staging directory is synced before publication commits, and startup hashes all canonical published files, which can slow startup for large upload trees. This repairs one local crash window, not a whole-instance live recovery path.
- **Legacy upload backfill:** an explicit [stopped-Authority tool](deployment/LEGACY_UPLOAD_BACKFILL.md) can preview and then migrate bounded batches of registered older files into `upload_published_v1` records. It skips missing and revoked names, refuses altered file shape or conflicting metadata, and refuses apply mode on a fenced/inactive data tree. Thirteen registry tests and a disposable command test passed. A [two-process loopback check](testing/DB_REPLICA_PROCESS_2026-09-27.md) then copied one newly backfilled file after an encrypted baseline. With sidecar copying enabled, the corresponding registry update also reached the passive tree; the published event and verified bytes provide a separate reconstruction path when the registry is stale. This does not backfill unregistered files or establish complete recovery or safe promotion.
- **High availability:** Wabi does not currently claim production active-active, automatic Authority failover, or split-brain-safe multi-writer state. The legacy in-memory heartbeat helper now reports a timed-out primary as down rather than declaring promotion; a focused WabiDB test passed. It is not wired to writer admission and supplies no quorum, epoch or lease.

### Clients and ecosystem

- Native phone clients are active work; Android/iOS release and physical-device acceptance are not yet a product guarantee.
- The runtime plugin framework is still being hardened. Operator-installed backend plugins should be treated as trusted code, not as safely sandboxed adversarial code.
- Broader profile/gaming/Steam work and additional social UX may exist on development branches; it is not a main-product claim until integrated and verified.
- Animated chat backdrops and other visual experiments may exist on branches without being part of the current release boundary.

### Calling

Calling works, but performance and correctness work continues across browser/native clients, reconnects, larger calls, screenshare, media transport, and real two-device/network acceptance. Synthetic/headful browser coverage is valuable but is not a substitute for physical-device certification.

- **1:1 call route (2026-11-29):** the two apps of a 1:1 call now [agree a route before connecting](architecture/CALLING_TRANSPORT_ARCHITECTURE.md#direct-call-route-handshake-2026-11-29). Automatic connects the two devices directly and falls back to this server's relay if the direct connection does not come up or is lost. "Direct only" has no server fallback. "Through this server only" opens no direct connection in a 1:1 call. Two settings with no route in common are refused with a reason instead of connecting in silence. A direct call gives each person's app the other's network address; that is disclosed next to the setting. Group calls and voice channels are unchanged: relay first, and voice channels never direct. Checked by unit tests, a socket contract test and a two-browser fake-media smoke on one machine. Calls between two real networks, TURN, the desktop and phone apps, and an older app against this server are not yet verified.

## Explicitly not claimed today

- Independently verified end-to-end encryption for DMs/private rooms.
- Operator-blind private content.
- Federation between independent Wabi servers.
- Global Wabi identities or a global username directory.
- Cross-server DMs implemented by servers talking to one another.
- Production active-active community state.
- Automatic backend failover / Authority election.
- Production-ready WabiDB peer replication or standby restore.
- A full CAD editor, parametric modeler, or authoritative DWG solid-model renderer.
- PDF/EPUB support in Reader unless/until those importers actually ship.
- Fully sandboxed untrusted plugins.
- A production-certified native mobile release.
- A built-in music streaming/catalog service. Music integration remains a rights/legal/product decision rather than something to bolt on casually.

## Privacy boundary

Wabi is privacy-oriented through self-hosting and minimized central dependence, but **self-hosted does not mean zero-trust**.

- The server operator controls the instance and can access server-readable content.
- New DMs/groups in the Tim rollout begin encryption-pending and may move to experimental encrypted text after participant devices are ready. Updated clients also upgrade future messages in older readable rooms when all devices are ready, unless server-readable mode was explicitly selected; historical plaintext remains readable. Explicit server-readable fallback needs each sender's confirmation; for a member's private chat with their own AI that is the Allow page. First-seen device keys come from the Authority, and the full client/protocol has not been independently verified.
- Retention and confidentiality are separate. `live` means not retained and is not private: the server can read a message while it exists. Timed retention hides a message after N days; the encrypted record remains on the server until a future compaction feature exists.
- Client-local preferences/effects/queues remain a different trust boundary from server state.
- Optional reverse proxies, tunnels, DERP relays, media services, external tools, and plugins add their own operators/software to the trust chain.
- Translator Assist does not use the Authority as a translation relay. A remote self-hosted translator is nevertheless another plaintext recipient for any text the user asks it to translate; localhost translation keeps that additional processing on the user's device.

See `PRIVACY_STANCE.md` and `SECURITY-MODEL.md` for detail.

## Release-readiness gates that matter most

The next meaningful confidence gains are not more feature-count checkboxes. They are proof that the existing product behaves correctly under failure and real use:

1. **WabiDB recovery** — keep restart/replay/crash tests green on the release candidate. The September 15 audit did not reproduce the previously unspecified regression; a real candidate backup/restore drill remains a separate gate.
2. **Backup/restore drill** — take a real stopped-server backup, restore it to a clean host, prove accounts/content/readiness, and document the exact supported compatibility boundary.
3. **Physical call matrix** — two real clients across representative networks, including reconnect, screenshare, audio routing, and optional TURN/SFU paths.
4. **Authorization audit** — continue endpoint/socket/admin permission review and preserve deny-by-default behavior for private resources.
5. **Desktop release checks** — platform packaging, upgrades, permissions, and sidecars on supported OSes.
6. **Mobile acceptance** — native build → emulator/device → network/media/background behavior before claiming mobile release readiness.
7. **Plugin trust boundary** — verify permission enforcement/sandbox expectations and make the UI/docs match what is truly isolated.
8. **Multi-node acceptance, later** — only call replication/standby HA after two-node convergence, restart catch-up, deletion semantics, passive-writer rules, Anchor realtime behavior, real export/import, and a tested manual promotion runbook all pass.

## Documentation rule

Use these labels consistently:

- **Available** — integrated into the current product line and has a real runtime path.
- **Optional** — available but requires explicit operator configuration or an external helper/service.
- **Experimental** — source exists, but correctness/release acceptance is incomplete and the feature should fail closed by default when safety matters.
- **Planned** — design or branch work only; do not describe it in present tense as a shipped capability.

When a feature crosses one of these boundaries, update this file, the root `README.md`, and the relevant architecture/deployment document in the same change.

## Pause all bots — live since 22 December 2026, not in `main` yet

One switch for the server's owner that refuses every bot until it is turned off again (Admin › Channels). It is on branch `claude/bold-pasteur-gfch5s` and on the owner's live server since 22 December 2026, not in `main` yet, and not tried with a real AI app. What it stops and what it does not is in the [security model](SECURITY-MODEL.md).

The bot activity log the owner reads leaves out which private chat a bot was in, unless the owner chooses to keep the ids (Admin › Privacy). This is in the same version. The log file on the server holds them either way.

## Direct payments — in `main`, provider settlement not integrated

The 2026-10-03 local payment candidate preserves direct user-bank/wallet transfers
and manual receipt, without custody, escrow or a transaction cut. It hardens
recipient/session isolation, rail/currency/amount rendering, durable metadata
admission and recipient-owned confirmation. Current account/role/owner proof is
retained through accepted writes and cancellation, including older admin aliases.
It also corrects PromptPay e-wallet proxy tags and refuses unsupported donation
checkout and unsafe historical QR instructions. It is in `main`; nothing here
moves money by itself. Current Rust routes have no Stripe/PayPal checkout, signed settlement
callbacks, refunds or disputes. Older Node/plugin plans do not establish current
provider support. Validation limitations and the remaining roadmap are recorded
in [the payment audit](plans/2026-10-03-payments-audit-and-hardening.md); see
[operator behavior](payments/DIRECT_TRANSFER_OPERATIONS.md) and
[current provider research](research/payments-direct-transfer-options-2026-10-03.md).

Local [packaged acceptance](testing/PAYMENTS_ACCEPTANCE_2026-10-03.md) passes all
12 instruction methods, eight exported QR decodes and ten real session/recovery
checks, including the corrected server-switch bootstrap race. Actual bank/wallet
settlement and Stripe/PayPal checkout remain unverified.

Browser acceptance for direct payments is not automated: the CI workflow `payments-acceptance.yml` runs the frontend, Rust and rail contract checks and builds the Authority, but no rendered-browser smoke runs there (the script it once referenced was never committed).

## Game Sync addon — in `main`, experimental, off by default
An experimental `game-sync` addon (under `core/addons/game-sync/`) adds a right-dock activity panel for shared real-time Go games in chat channels. v1 scope: Go 9x9/13x13/19x19, two players per channel, server-validated moves, in-memory sessions (not retained across restarts). The panel is named **Go**, is built on the design kit (kit select/segmented/empty/notice states, one roving-tabindex board), and its frame says **Live only · not saved** because sessions are in memory. Off in the live version unless the operator turns it on; ratings, chess, analysis tools, and persistence are deferred (see `docs/plans/2026-10-15-game-sync-panel.md`). Governed by `WABI_GAME_SYNC_ENABLED` (off by default) and the in-app switch.
