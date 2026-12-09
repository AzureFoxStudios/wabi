# Authorization adjudication — plan

**Date:** 2026-12-08

**Branch:** `claude/bold-pasteur-gfch5s`, cut from main `827ba24`.

**Status:** in progress. This page is the working plan; results go in `docs/audits/` when they exist. Nothing here is deployed.

## Goal

Answer one question for every way into `wabi-server`: **can someone reach this who should not, and is there a test that would catch it if they could?**

"Every way in" means the 355 HTTP route declarations and 98 Socket.IO events in the generated matrix, plus the surfaces the matrix does not describe: the native `/ws` protocol, the Anchor proxy, helper and node endpoints, and the plugin loader.

## What already exists, and what is missing

The November audit (`docs/audits/2026-11-backend-security-audit.md`) built the inventory and stopped there:

- `scripts/security/generate_authz_matrix.py` lists every route and event with the guard *keywords* found in its handler. The matrix says of itself that it "does not prove that a guard is correct".
- 84 HTTP rows and 29 Socket.IO rows are still marked `REVIEW` (backlog item B-13).
- That audit had no Rust toolchain. Its regression tests were written and never run.

So the inventory is done. The missing work is judgement and proof:

1. read each handler and decide whether its check actually ties the caller to the resource;
2. confirm every suspected hole by trying to refute it;
3. fix the confirmed ones with a test that fails before the fix;
4. leave a fence that fails when a new route is added without a decision.

## Rounds

Each round is one or more workflows. Results are committed and pushed between rounds so a lost session loses at most one round.

| # | Round | What runs | Output |
|---|---|---|---|
| 0 | Scout | Inline. Read prior audits, regenerate the matrix, compile the test suite, record the baseline test result. | This plan; baseline log |
| 1 | Guard model | 5 readers, one per layer (HTTP sign-in and roles; bots, Lore and service tokens; channel, DM and call checks; realtime; router layers, node principals and the test harness). | One primer every later agent reads first |
| 2 | Pilot | 3–4 units end to end, to check the prompts produce usable verdicts before the bulk is spent. | Adjusted prompts |
| 3 | Adjudicate | Every route and event, in units of about ten handlers. One agent per unit traces each handler from router layer to store call and gives a verdict with file and line. | A verdict for every entry point |
| 4 | Sweep | About a dozen agents, each hunting one class across the whole server (bot reach, guests, REST versus socket parity, nested IDs, DM privacy, uploads, role ladder, revocation, node secrets, broadcast leaks, unauthenticated surface, alternate write paths around room protection). Each is blind to round 3. | Findings round 3 could miss |
| 5 | Verify | Every finding gets two independent checks: one tries to find the guard that makes it wrong, one must write the exact attack. They must agree; a third decides when they do not. | Confirmed findings only |
| 6 | Report | Inline. Merge duplicates, write the report, record a rationale for every `REVIEW` row. | `docs/audits/2026-12-authorization-adjudication.md` |
| 7 | Fix | One finding at a time (the build is too heavy to run several at once): regression test first, then the fix, then the affected suites. | Commits, one per finding or tight group |
| 8 | Fence | A table-driven contract test that probes every route with no credential and with an unrelated account, against an explicit allowlist of public routes. A new route without a decision fails it. | `tests/authz_default_deny_contract.rs` |
| 9 | Review | Independent review of the whole diff, full test run, status docs updated. | Final push |

## Revised order after the first usage window

The first window ended 45 minutes in. One window pays for roughly a dozen agents; the table above needs a few hundred. Running six agents at once also meant six were cut off together and their work was lost.

The rounds are unchanged in purpose and reordered by value per agent:

1. **Leads first.** The guard model (round 1) and the one finished pilot unit already name 27 concrete leads. Verify those, grouped so related leads share one agent (11 agents), before any open-ended reading.
2. **Prove by test, not by opinion.** A verified lead becomes a regression test that must fail on the current code and pass after the fix. That replaces the second and third verification agents per finding: a failing test is stronger evidence than a second reader.
3. **Fix one at a time**, as before.
4. **Fence** (round 8) next, because it is cheap and permanent.
5. **Adjudicate the remaining 59 units in risk order** — realtime events and member-data routes first; test fixtures, dev binaries and uncompiled modules last — for as many windows as the owner chooses to spend. The cross-cutting sweeps (round 4) follow, one round per class instead of three.

One workflow runs at a time, two agents at most, so a limit can cut off two agents and no more. Finished agents are cached; a cut-off round resumes from its journal.

### Which model does what

The owner's Fable allowance will run out before the Opus one (stated 2026-12-08), so the agent work moved to Opus:

| Work | Model |
|---|---|
| Lead verification: first three groups | Fable (finished before the change) |
| Lead verification: remaining eight groups | Opus |
| Adjudicating the 59 remaining units, and verifying their findings | Opus |
| Fix agents and the default-deny fence | Opus |
| Checkpoint commits of evidence | Haiku |
| Orchestration between rounds; choosing which verified findings to fix | Fable, kept to as few turns as possible |

The adjudication workflow checkpoints itself: every six units a small agent rebuilds `docs/audits/evidence/2026-12-authz/results/` from the journals, commits and pushes. It therefore keeps making durable progress with no Fable turn at all. Because it only reads, it runs alongside the lead verification and, later, the fix round; that is the one exception to "one workflow at a time".

## Progress

Updated 2026-12-09 04:10 UTC. A usage window has paid for roughly 8 million agent tokens (about 50 Opus agents); finished agents are kept and cut-off ones are re-run from the journal.

| Step | State |
|---|---|
| Guard model | Done. `docs/audits/evidence/2026-12-authz/guard-model-primer.md`. Written before the fixes below, so the code wins where they differ. |
| Leads | Done. 27 checked: 19 real, 2 real but deliberate, 6 not real. `results/leads.json` |
| Units | Done. All 60 adjudicated, 528 entry points: 426 sufficient, 43 public by design, 25 insufficient, 25 not in a production build, 9 uncertain. The 9 uncertain ones were settled later: 3 sufficient, 6 waiting on an owner decision (`results/uncertain.json`). `results/rows.json` |
| Sweeps | Done. 14 whole-server lenses on the fixed code, two rounds each at most: 27 vulnerabilities, 20 of them new, all 20 confirmed by a second reader. |
| Fixes | 40 commits, each with a regression test that failed first: 10 from the leads, 2 for the fence, 10 from the unit findings, 7 owner-approved changes and 11 from the sweeps. |
| Fence | `tests/authz_default_deny_contract.rs` probes all 377 routes in `docs/audits/authz-routes.json` with no credential and passes. Four routes that answer anonymously wait for the owner in its `OPEN_PENDING_OWNER_DECISION` list (`GET /addons`, `/addons/{id}`, `/blobs/{hash}`, `/blobs/{hash}/meta`). |
| Independent review | Done. 21 reviewers read the 40 fix commits without the fixers' reasoning and reported 56 problems; a second reader confirmed 54. Among them: one high-severity lock-order bug a fix introduced (voice relink could hang the server, repaired in `32b75fc`) and a missing `.await` that meant game moves never reached other players (`2dfe9f9`). `results/review.json` |
| Repairs | Done. 26 repair tasks: 22 fixed, 2 partly fixed, 2 changed nothing because they needed an owner decision. The rank rule below has since settled the two rank items among those. Every touched test target also ran three times in a row with no test changing result. |
| Notes | Done. The 186 hardening and design notes are sorted against the fixed code: 31 already fixed, 41 duplicates, 43 owner questions, 33 backlog, 29 missing refusal tests, 1 inaccurate, 8 escalated. All 8 escalated notes are confirmed real (1 medium, 7 low) and are not fixed yet. |
| Extra hunts | Done. A critic named six areas the earlier passes had not covered; the hunts there gave 23 findings. All 5 classed as vulnerabilities are confirmed (1 medium: registration accepts a handle without checking it is unique; 4 low) and are not fixed yet. The other 18 notes are being sorted by the planner. |
| Full suite | After the repairs: 1237 passed, 13 failed. Twelve are the sandbox-only failures in `.agents/skills/wabi-run-tests/SKILL.md`. The thirteenth is real and open: `dm_encryption_contract::bots_post_in_a_new_room_only_after_every_human_member_chose_server_readable` sets a stored unprompted exception for a bot in a group to isolate the consent rule, and `d5b8a3c` made such an exception count for nothing in a DM or group. Its set-up has to meet the trigger rule the ordinary way; it is the first task of the next fix round. |
| Rank rule | Decided by the owner 2026-12-09 (below). A read-only round is mapping every staff power against it and planning the fixes. |
| Still to do | One fix round, one task at a time: the failing test above, the rank-rule fixes, the 13 confirmed holes that are still open, and the missing refusal tests. Then an independent review of those commits, the full suite, the report and the final review. |

Left for the owner by the fix and repair rounds, beyond the tables below:

- Push subscriptions outlive a password reset, token revocation and a server ban (`push-messages#2`). Closing it touches the stored push records and needs real push delivery to validate.
- A member who adds someone else's chat attachment to an album cannot take it back out (`albums-incidents#1`). The repair needs a new stored field saying who added the item, which is a persisted-record change (`AGENTS.md` rule 5).
- The loopback check on the operator screen is void behind a same-host proxy that adds no forwarding header (`operator#1`). The server cannot tell such a proxy from a local caller without configuration the operator has to supply.
- Smaller follow-ups each fix and repair agent reported are kept in the workflow journals and go into the report.
- Before any deploy, on real devices and a real browser: a two-device call, the admin password reset screen, dragging channels that have breakouts, and `workspace-browser-smoke.mjs` against a release binary.

The fix chain decides by itself which verified findings it may fix. A finding goes to the owner, unfixed, when its fix would change a persisted record, change behaviour a doc or test describes as intended, need a real device or browser to validate, or need more than a small client change.

## Owner decisions

Asked and answered 2026-12-08. These were reported as "owner decides" because each changes product behaviour; the owner chose to change all of them. They are fixed in their own round after the current fix chain, under the same rules (failing test first, one at a time).

| Item | Decision |
|---|---|
| Direct-call connection data reaches the callee before they accept (L11) | Fix now: only the ring gets through until the call is accepted. Server change and tests; the owner tries a real two-device call before deploying, because real audio cannot be tested here. |
| The previous owner's recovery codes still work after ownership is transferred (L02) | Cancel them at transfer. If that needs a stored-format change, stop and report instead (`AGENTS.md` rule 5). |
| Admin password reset of an ordinary member needs no step-up | Require step-up, with the matching change to the admin screen. The screen change is not browser-tested here. |
| Guests can add reactions; the existing check never fires (L09) | Block guest reactions. |
| A channel timeout does not stop speaking in that channel's voice room (`sio-voice-channels#3`) | A timeout also stops speaking in voice. |
| Everyone receives the roster of role-restricted voice rooms (L04) | Send a restricted room's roster only to accounts that can access the room. Ordinary rooms are unchanged. |
| Voice mute, deafen and kick do not compare rank (`sio-voice-channels#2`, `sio-voice-moderation-breakout#2`) | Refuse them against a target of equal or higher rank. |

Not asked, left unchanged and reported: whether guests may ring members at all; anonymous blob download by hash; peer-to-peer file offers with no relationship check; the public add-on list (F-08); LAN discovery for guests and bots; moderators deleting messages of higher-ranked authors; upload init without a channel (L14); the LAN candidate filter (L20).

### Rank rule (owner, 2026-12-09)

The owner's words: the owner is the final authority on a server ("if he doesn't want responsibility he should not be running the service; that's why there's a transfer ability"), "a private shouldn't be able to shut the president up by an order", and otherwise "standard logic and good leadership structuring".

Read as the rules below. They only ever add refusals; they never give a power to an account that lacked it, except the owner's "Admins can act on other admins" switch, which, when on, gives admins the listed Peer powers over other admins (see "The admins-on-admins switch as built" below).

1. The ladder is owner, admin, moderator, member, guest. A bot holds no staff rank.
2. A staff power used on another account, or on something that account wrote or owns, works only when the actor strictly outranks that account. Equal rank is refused: an admin cannot act on another admin, a moderator not on another moderator. The one exception is equal admin rank while the owner has turned on `staff_peer_actions`, and then only at the Peer sites listed below. Nobody can use a staff power on the owner. The owner can use every staff power on anyone.
3. Lifting a restriction (unmute, undeafen, unban, ending a timeout) is a staff power on the restricted account, so the same comparison applies. A muted admin cannot lift a mute the owner placed, and neither can another admin, switch or not: a voice mute or deafen the owner placed on an admin is lifted only by the owner. The comparison is with the current owner, so a mute a previous owner placed before an ownership transfer counts as placed by a non-owner.
4. Granting or removing a role needs both: the actor outranks the target as it stands, and the role is below the actor's own rank. Only the owner makes an admin. Only the owner unmakes one, except that while the switch is on an admin can unmake another admin by giving them the Moderator or Member role; admins listed in the server configuration (`WABI_ADMIN_USER_IDS`) cannot be demoted by anyone in the app, the owner included; that needs the configuration.
5. An action that reaches everyone at once (for example revoking every session) and would hit accounts of equal or higher rank is for the owner only.
6. Unchanged: what an account does to itself or to its own content, ordinary member features, and reading. Server rank gives no new power inside a DM or group.

This settles the two items left for the owner below (an admin removing another admin's role through `assign-role`; lifting a voice mute without a rank check) and the rank questions among the sorted notes. It is applied in its own round: a read-only map of every staff power first, then fixes one at a time with a failing test first.

The map and the plan are in `results/rank-map.json` and `results/round5-plan.json`: 136 staff powers, 84 of which let an actor reach an equal or higher rank today. The round applies 19 of the 20 planned rank tasks. Changed before it started:

- Held back as an owner question: making a voice room listen-only. The plan made it owner-only because the setting silences the owner too; that would take an ordinary room setting away from admins. The alternative is that listen-only never silences the owner or an admin.
- Narrowed: pinning. The rank comparison is added for community channels only. Pinning inside a DM or group, which today only a participant who is an admin can do, is left as it is until the owner decides whether every participant or nobody may pin there.
- Narrowed: closing an SFU media room becomes owner-only. The plan also refused it to the owner for a DM or group call; the owner keeps that power until the question of the owner's reach into private conversations is decided.

Three points the first message left open were answered by the owner later the same day:

- Equal rank. Communities build their own structures, so acting on an equal (an admin on an admin) should be an ability the owner grants when a role is set up, not something fixed either way. The default stays "strictly lower only", which is what the round builds, in one helper. An owner-granted opt-in was designed in a read-only round (`docs/audits/evidence/2026-12-authz/results/peer-power-design.json`). The owner approved building it on 2026-12-09: one switch, "Admins can act on other admins", off by default, changed only by the owner, for admins only; an admin demoted through it is an ordinary member afterwards; demoting asks for no second password. The owner's conditions: there are controls, a server that wants to stay strict is not pushed out of it and one that wants to loosen is not held back, and the default is a bare minimal set-up that works with nothing configured. It is built in its own round after the rank round is reviewed and repaired, and re-planned against the code as it stands then, because the design predates most of the rank commits. The re-plan (`docs/audits/evidence/2026-12-authz/results/peer-switch-plan.json`) keeps the shared rank check strict and uses a separate peer-aware check only at the approved places: demotion, voice moderation, and deleting or pinning community content. Two further owner answers on 2026-12-09: admins never edit each other's content, switch or not ("feels wrong, like petty fights"); and a restriction the owner placed on an admin, such as a voice mute, is lifted only by the owner ("if an owner voice mutes an admin it's probably serious"). Still on their cautious defaults until the owner says otherwise: admins do not time out or channel-ban each other directly, and the old remove-role command is left as it is.
- Undoing. A lower rank may lift a restriction a higher rank placed on an account below both of them, for example a moderator who hears an appeal. There is no comparison with whoever placed it; the actor only has to outrank the restricted account. A server that wants more can add approvals later (an idea, not built); otherwise people talk it through or place the restriction again.
- Hosting powers. Issuing helper-node credentials and similar set-up work stays with the owner and admins, so a group can share it. No change.

Not settled, still listed as questions: what guests may do, what bots may do in DMs and groups, what admins may see of private conversations, the Lore defaults and the anonymous routes.

Ideas the owner raised, recorded and not built: an optional mode, off by default, in which admins can vote to replace an owner (off by default because a corrupt set of admins could abuse it); the owner's options to move the hosting or stop hosting; a full teardown was judged overreach toward the people running anchors.

#### The admins-on-admins switch as built (branch, 2026-12-09)

Built on this branch in commits `9c24158` to `4c39c03`; not merged or deployed. Nobody has tried it in a real browser or on a second device; the evidence is the server contract tests and the frontend unit tests.

Storage and the setting. The switch is the `staff_peer_actions` key of `admin_policies.json` in the data directory, not a WabiDB record, so no stored record, event or projection changed. `GET /api/admin/policies/staff_peer_actions` answers any admin (off, `{"adminsOnAdmins": false}`, when nothing is saved). `POST` is refused to everyone but the owner; the body must be exactly `{"adminsOnAdmins": true|false}`, and the server stores `{"adminsOnAdmins", "changedBy", "changedAt"}` itself. Turning it on needs an `X-Stepup-Token` that belongs to the owner and was minted at most 120 seconds earlier; turning it off needs none (`api/admin.rs`, `save_policy`). The rank checks read the switch through `AppState::admin_peer_actions_granted`, which reads the file on every call without a lock or cache; a missing or unreadable file, bad JSON, a missing key or a value that is not `true` reads as off. Startup logs `staff_peer_actions: admins can act on other admins (owner switch is ON)` when it is on (`startup.rs`). Admin › Roles shows the switch; the owner turns it on with a password and off without one, other admins see it read-only.

Mechanism. `AppState::outranks`, `outranks_with_owner`, `staff_rank` and `staff_rank_with_owner` are unchanged and stay strict. A separate `AppState::outranks_or_peer(PeerAction, actor, target)` returns the strict answer first; when that refuses, it allows the action only if both accounts rank exactly admin, they are different accounts, neither is the owner, and the switch reads on. `PeerAction` has three values: `DemoteAdmin`, `VoiceModeration` and `CommunityContent`. The two voice wrappers, `voice_moderator_outranks` and `voice_relocation_allowed`, and the forum and gallery checks, `can_moderate` (`api/forum.rs`) and `require_author_or_moderator` (`api/gallery.rs`), take an explicit `peer: Option<PeerAction>` argument; their strict callers pass a literal `None`, which the classification test checks. `tests/staff_peer_classification_contract.rs` lists every call of the rank helpers by file, enclosing fn and token as Strict, Peer, Wrapper or Def, and fails when a call is unlisted or moved, when a Strict fn mentions `PeerAction`, or when a Peer fn does not name its `PeerAction`. It does not see hand-written comparisons through `has_role`, `get_user_role` or `is_admin`; the switch-on tests in `tests/staff_peer_actions_contract.rs` (for example `keep_strict_sites_refuse_a_peer_admin_with_switch_on`) cover the sites that use them. Lifting a server ban on an admin has its own owner-only guard in `handle_admin_unban_user`.

The Peer sites, the only places the switch reaches:

- Demotion (`handle_assign_role`, `DemoteAdmin`): an admin can give another admin the Moderator or Member role (Artist, Developer and the Lore tiers are stored as Member). The grant ceiling still refuses Admin and Owner, the owner's role cannot be changed, and an admin listed in `WABI_ADMIN_USER_IDS` cannot be moved off Admin by anyone in the app. The `rbac` event records the acting admin as `assignedBy`. The old remove-role command stays strict.
- Voice (`VoiceModeration`): mute, deafen and kick (`on_voice_mute`, `on_voice_deafen`, `on_voice_channel_kick`); moving into a voice channel or a breakout room, and breakout auto-assignment (`voice_relocation_allowed`); closing breakout rooms (`on_close_breakout_rooms`), refused while the owner is in one of them or created one. Unmute and undeafen (`on_voice_unmute`, `on_voice_undeafen`) allow a peer lift only when the stored restriction names who placed it and that is not the current owner; an owner-placed, unattributed or unreadable record refuses. These handlers act only on Voice channels.
- Community content (`CommunityContent`): deleting and pinning another admin's message (`on_delete_message`, `on_toggle_pin`) only when the channel is known to be a community channel (a failed lookup, a DM or a group is not); ending another admin's presentation (`workspace_present.rs`, `control`) only when the presentation has a channel that is not a DM or group and the switch also passes for the current presenter, so a presentation handed to the owner stays the owner's to end; deleting another admin's forum post (`delete_post`), gallery work (`delete_work`), feedback on a gallery work (`delete_feedback`) and album (`albums.rs` `delete_album`) in a channel that is not a DM or group. Deleting an album or a gallery work also removes what others, the owner included, added to it. Editing posts and works, choosing a forum solution, incidents and removing album items pass `None` and stay strict.

Everything else on an admin stays with the owner when the switch is on. Switch-on tests in `tests/staff_peer_actions_contract.rs` pin that an admin is refused, with nothing written, for: making anyone an admin, changing the owner's role or a configured admin's; changing the switch; server bans and lifting them; the old remove-role command; password resets and signing an admin out; report case actions and report status changes; listed roles; upload revocation; payment blocks and lifting them; lifting a voice restriction the current owner placed; editing another admin's message, forum post or gallery work; and removing an item another admin added to an album. Signing everyone out was already owner-only. The remaining sites (among them Lore tokens and repositories, Tailcat device keys, booster sessions, service roles, role reactions, wiki pages and project runs) are Strict rows in the classification table, or use hand-written comparisons outside it, and do not read the switch.

Once an admin is demoted to Moderator or Member, the strict rule treats them as one: any admin can then ban them, sign them out, or reset their password and sign in as them, which shows their server-readable private messages (older rooms and plaintext fallbacks). Experimental encrypted messages sent to them before that sign-in stay on their devices, but the sign-in enrolls a new device and other participants' clients add it to the conversation key without asking, so encrypted messages sent to them after that reach the signed-in admin too (`docs/ENCRYPTION_STATUS.md`, known gaps: new devices are accepted without telling the user).

Known limit, older than the switch and unchanged by it: any admin can save a server safety rule (`PUT /api/server-center/safety`) whose Timeout or Ban action then applies to other admins who post a matching server-readable message. Only the owner's messages skip the safety rules.

## Rules for this work

- A finding counts only when it names the attacker, the request and what they gain. "Looks unguarded" is not a finding.
- Fixes tighten checks. No check is loosened to make a client path pass (`AGENTS.md`, contribution rules).
- No durable record changes. If a fix would need one, it stops and is reported (`AGENTS.md` rule 5).
- Tests are never skipped or weakened to get green.
- Behaviour that looks deliberate (for example the public add-on list, F-08) is reported as an owner decision, not changed.
- No pull request, deploy or merge is part of this plan.

## Not covered

- Rate limiting, denial of service, dependency advisories and browser-side issues, except where one directly bypasses a permission check.
- The frontend. A check that exists only in the client is treated as absent.
- Physical-device and live-server testing. Everything here is source review plus tests against a local build.
- Independent verification of the experimental encryption. This audit asks who may call what; it does not review the cryptography.
