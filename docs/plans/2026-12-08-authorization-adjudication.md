# Authorization adjudication — plan

**Date:** 2026-12-08

**Branch:** `claude/bold-pasteur-gfch5s`, cut from main `827ba24`.

**Status:** audit work finished on the branch; waiting for the owner's answers, real-device checks and a merge decision. This page is the working plan and running record. The results are in the report, [`docs/audits/2026-12-authorization-adjudication.md`](../audits/2026-12-authorization-adjudication.md). Nothing here is merged or deployed.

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

### How the agent work was split

The owner's allowance for the first model would run out before the allowance for a second one (stated 2026-12-08), so most agent work moved to the second model. The first three lead-verification groups finished before the change. The remaining eight groups, the adjudication of the 59 remaining units and the verification of their findings, the fix agents and the default-deny fence ran on the second model. Checkpoint commits of evidence ran on a small model. Orchestration between rounds, including the choice of which verified findings to fix, stayed on the first model and was kept to as few turns as possible.

The adjudication workflow checkpoints itself: every six units a small agent rebuilds `docs/audits/evidence/2026-12-authz/results/` from the journals, commits and pushes. It therefore keeps making durable progress with no orchestration turn at all. Because it only reads, it runs alongside the lead verification and, later, the fix round; that is the one exception to "one workflow at a time".

## Progress

Updated 2026-12-10, at `014efec`. The report is [`docs/audits/2026-12-authorization-adjudication.md`](../audits/2026-12-authorization-adjudication.md), with a [per-entry-point appendix](../audits/2026-12-authorization-adjudication-rows.md); its figures are the ones used here. The report's figures were checked at `223fe53`, 214 commits after the branch's starting point (`827ba24`); commits up to `1f4c802` changed only documents, including agent skill files under `.agents/skills/` that were brought in line with the code in `c4e70b1`. The round of 10 December (`f198aae` to `b1ad0ef`) changed code again; the report describes it in [the round of 10 December](../audits/2026-12-authorization-adjudication.md#after-the-report-the-round-of-10-december), from the agents' own record, which is not in the evidence files. Everything below is on the branch: not merged, not deployed. AI agents did the work and AI second readers checked it; no human security reviewer has checked any of it.

| Step | State |
|---|---|
| Guard model | Done. `docs/audits/evidence/2026-12-authz/guard-model-primer.md`. Written before the fixes, so the code wins where they differ. |
| Leads | Done. 27 checked: 19 real, 2 real but deliberate, 6 not real. `results/leads.json` |
| Units | Done. All 60 adjudicated, 528 entry points: 426 sufficient, 43 public by design, 25 insufficient, 25 not in a production build, 9 uncertain. Of the 25 insufficient, 24 are fixed on the branch and 1 is partly fixed (who may break a Lore lock, owner question 34). Of the 9 uncertain, 3 were later judged sufficient and 6 wait for the owner. `results/rows.json`, `results/uncertain.json` |
| Sweeps | Done. 14 whole-server sweeps gave 100 findings: 27 vulnerabilities, 20 of them new, all 20 confirmed by a second reader. |
| First fixes | Done. 40 tasks: 39 fixes plus the fence. 35 fixed, 4 partly fixed. Each fix began with a regression test meant to fail on the old code. |
| Fence | Done. `tests/authz_default_deny_contract.rs` checks the 377 production API routes in `docs/audits/authz-routes.json` and passes. In the full test build it probes 364 with no credential, checks that the 12 behind switched-off features are absent, and skips 1 duplicate. Two routes still answer anonymously (`GET /addons`, `/addons/{id}`): they are answered by question 39 (signed-in only; not built). The two file routes (`/blobs/{hash}`, `/blobs/{hash}/meta`) now refuse anonymous callers with 401 and need an account credential or a paired blob-cache helper's node credential (question 38; built on the branch in `bf11fda`, not merged or deployed; still no per-room check). It does not try a signed-in account that should be refused, and does not cover Socket.IO or `/ws`. |
| First review and repairs | Done. Reviewers reported 56 problems in the 40 fix commits; a second reader confirmed 54. 26 repair tasks: 22 fixed, 2 partly fixed, 2 changed nothing because they needed an owner decision. |
| Notes | Done. 186 hardening and design notes sorted: 43 owner questions, 41 duplicates, 33 backlog, 31 already fixed, 29 missing refusal tests, 8 escalated to real holes, 1 inaccurate. |
| Extra hunts | Done. Six areas the earlier passes missed gave 23 findings. All 5 vulnerabilities were confirmed. The other 18 had no second reading until 10 December: then 11 were found real, 3 already fixed and 4 not a problem. `findings.json` still says "unverified" for them. |
| Rank rule | Done on the branch. A map made 136 entries for staff powers; 84 broke the rule and 78 of those were changed. The round ran 32 tasks: 31 fixed, 1 blocked because the sandbox cannot build the desktop shell (a later task did it). Any admin can still delete a whole community channel; that was not fixed. |
| Admins-on-admins switch | Built on the branch in 6 tasks: 5 fixed, 1 partly fixed. Off by default; only the owner can change it. Its warning text changed after the owner approved the wording. |
| Missing refusal tests | Done. 24 tasks: 22 added tests for refusals that already worked, 1 found a case that is not refused (owner question 46), 1 closed a remaining hole. |
| Reviews, all four rounds | Done. 145 problems reported; 129 confirmed, 13 not a problem, 3 not second-read until 10 December, when all 3 were judged already fixed. 3 confirmed problems were rated high by both the reviewer and the second reader, all found in fix commits: two fixes that left a way round, and one new fault a fix added. 74 repair tasks: 68 fixed, 4 partly fixed, 2 changed nothing. |
| Findings overall | 259 findings: 56 confirmed, 18 unverified. `results/findings.json` |
| Repeat-run checks | Four checks during the audit, new tests run three times each, and one after the round of 10 December (no test changed result; three timing risks noted, not named). One found a flaky test; its connection helper was fixed in `5b92f54`. After the connect-helper fix (`36435a1`, `1ca43db`), the 8 changed test files ran 3 times each and `channel_access_contract` 15 times; no test changed result. |
| Full server suite | Six runs, each once, in the sandbox: 1182 passed / 13 failed after the first fixes; 1208 / 12 after the second set; 1237 / 13 after the first review (the extra failure was a test set-up, changed in `e56c2ed`); 1326 / 12 after the rank rule; 1355 / 12 after the switch; 1410 / 13 after the missing refusal tests. Twelve failures each time are the sandbox-only list in `.agents/skills/wabi-run-tests/SKILL.md`. The thirteenth in the sixth run, `racing_answer_and_cancel_never_leave_a_signalling_link`, timed out once and passed four re-runs; the connect-time defect suggested as its cause was confirmed and fixed on 10 December (`da03c70`), and whether it caused the timeout is not proven. A seventh run, after the round of 10 December: 1443 / 13. The same 12, and `concurrent_opposing_parent_changes_cannot_store_a_parent_loop` (added in `9d6f712`), which failed by chance while connecting (1 of 9 runs alone). The cause was the tests' connection helper, not the server: a routine ping can arrive before or with the "connected" answer, and the helper read the first reply as one message. Fixed in the test helpers only (`36435a1`, `1ca43db`); before the fix the test failed 5 of 40 runs alone and 13 of 25 under load, after it 0 of 60 alone and 0 of 30 under load. `racing_answer_and_cancel_never_leave_a_signalling_link` passed. An eighth run, after that fix, at `7fe6412`: 1446 / 12, all 12 on the sandbox-only list. A ninth run, after the owner's answers 28, 27 and 29 were built and repaired, at `99d2eb1`: 1458 / 12 (12 skipped on purpose), all 12 on the sandbox-only list. A unit-test helper in `src/socketio/shared.rs` has the same flaw and was not changed. |
| Owner questions | Answered in large part on 10 December (see [Answers to the numbered questions](#answers-to-the-numbered-questions-owner-2026-12-10)); the owner's later replies the same day settled questions 4, 10, 19, 24, 38, 45, 46 and the channel-delete question, and the fourth and fifth replies settled the guardrail design for question 32 and twelve follow-up questions, so only three small questions listed under the answers wait. Building started with questions 28, 27 and 29. Before that: prepared. 45 questions with a recommended answer (a) each, plus question 46 found at the end. A build plan for (a) of questions 1 to 45 was checked against the code. Nothing in it is approved or built. `results/owner-questions.json`, `results/owner-answers-plan.json` |
| Report | Done. Its figures were checked against the evidence files and the code at `223fe53`. Updated at `014efec` with a section on [the round of 10 December](../audits/2026-12-authorization-adjudication.md#after-the-report-the-round-of-10-december). |
| Round of 10 December | Done on the branch. Second readings of the 18 findings and 3 review problems left unchecked. The dropped-`join`-after-connect defect confirmed and fixed (`da03c70`), with an older bug that let a broken connect hold the revocations lock (`eec5e20`, repaired in `649d22f` and `b1ad0ef`). 12 more gaps fixed, each with a failing-first test. Review: 18 problems reported, 16 confirmed (1 high, a new lock hang), 12 repair tasks, all recorded as fixed. AI work; no human review; not tried in a browser. |
| Owner answers 28, 27 and 29 | Built on the branch, 10 December (`ba29587` to `99d2eb1`; not merged, not deployed). 9 build tasks: 7 fixed, 1 only added tests (private calls already refused staff), 1 blocked because it changed an existing test's expectations from 403 to 404, later built during repair (`f7ca5ca`). Review: 9 problems reached repair, each confirmed by a second AI reader; 5 repair tasks, all fixed (`0c53eb4`, `f7ca5ca`, `476ae6d`, `cc6161b`, `99d2eb1`). Three existing tests now expect 404 instead of 403 for the same refused callers, following answer 28. New tests ran 3 times each with no change of result; full run 1458 / 12, all on the sandbox-only list. Not tried in a real browser or on a second device. See the report's [section on these answers](../audits/2026-12-authorization-adjudication.md#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december). |
| Status docs | Updated on 9 December and again on 10 December: backlog item B-13 (partly done, not met) and new items B-20 to B-26 in `docs/audits/2026-11-hardening-backlog.md`, the audit entry in `docs/PROJECT_STATUS.md`, `docs/audits/evidence/README.md`. |
| Final review of the whole branch | Not done. The plan's last step, an independent review of the whole diff, has not run. |
| GitHub CI | Never run on the branch: no check runs for `014efec` when checked on 10 December. The branch's own private-details check passes again since `f198aae`, and `scripts/tests` is OK. |
| Still to do | 1. The owner answers the questions that still wait, and the answers are built. 2. The real-browser and real-device checks in the report's "Before any deploy". 3. CI on the branch. 4. A human security review. 5. Then a decision about merging. |

Left for the owner, from the report's [still-open section](../audits/2026-12-authorization-adjudication.md#what-is-still-open-and-what-this-audit-does-not-show):

- The owner's later replies on 10 December settled questions 4, 10, 19, 24, 38, 45, 46 and the channel-delete question. The fourth and fifth replies settled the guardrail design for question 32 and twelve follow-up questions; three small questions listed under the answers wait. The answers are in the table below; building started with questions 28, 27 and 29.
- Six first-pass holes are open with no fix, among them the bundled TURN relay reaching private addresses (`execution-proxy#5`) and phone notifications that outlive a ban, a password reset or "sign out everywhere" (`push-messages#2`). Four more are partly fixed, and 4 more holes from later rounds are not fully fixed.
- Any admin can still delete a whole community channel, including the owner's. This breaks the rank rule and was not fixed.
- Two routes still answer callers who are not signed in: the add-on list and one add-on's details, for which the owner answered question 39 on 10 December (signed-in only; not built). File download and file details by hash now need an account credential or a paired blob-cache helper's node credential (question 38; built on the branch, not merged or deployed; still no per-room check).
- A member who adds someone else's chat picture to an album cannot take it out again; recording who added an item is a stored-record change (owner question 31, `AGENTS.md` rule 5).
- Open choices beyond the numbered questions, such as which admin actions should need a password re-check.
- The switch's changed warning text needs the owner's approval, and its Spanish and Thai text needs a native speaker.
- Before any deploy, on real devices and a real browser: a two-device call, the admin password reset screen, the terminal admin reset, dragging channels that have breakouts, `workspace-browser-smoke.mjs` against a release build, the switch screens, and a desktop release build. None has been done.
- The 18 findings and 3 review problems left without a second reading had one on 10 December. Of the 10 real ones still open, most wait for the owner: socket rate limits (2), webhook author ids, and the desktop findings under question 45.

The fix chain decides by itself which verified findings it may fix. A finding goes to the owner, unfixed, when its fix would change a persisted record, change behaviour a doc or test describes as intended, need a real device or browser to validate, or need more than a small client change.

## Owner decisions

Asked and answered 2026-12-08. These were reported as "owner decides" because each changes product behaviour; the owner chose to change all of them. They are fixed in their own round after the current fix chain, under the same rules (failing test first, one at a time). All seven are now fixed on the branch.

| Item | Decision |
|---|---|
| Direct-call connection data reaches the callee before they accept (L11) | Fix now: only the ring gets through until the call is accepted. Server change and tests; the owner tries a real two-device call before deploying, because real audio cannot be tested here. |
| The previous owner's recovery codes still work after ownership is transferred (L02) | Cancel them at transfer. If that needs a stored-format change, stop and report instead (`AGENTS.md` rule 5). |
| Admin password reset of an ordinary member needs no step-up | Require step-up, with the matching change to the admin screen. The screen change is not browser-tested here. |
| Guests can add reactions; the existing check never fires (L09) | Block guest reactions. |
| A channel timeout does not stop speaking in that channel's voice room (`sio-voice-channels#3`) | A timeout also stops speaking in voice. |
| Everyone receives the roster of role-restricted voice rooms (L04) | Send a restricted room's roster only to accounts that can access the room. Ordinary rooms are unchanged. |
| Voice mute, deafen and kick do not compare rank (`sio-voice-channels#2`, `sio-voice-moderation-breakout#2`) | Refuse them against a target of equal or higher rank. |

Not asked, left unchanged and reported: whether guests may ring members at all; anonymous blob download by hash; peer-to-peer file offers with no relationship check; the public add-on list (F-08); LAN discovery for guests and bots; moderators deleting messages of higher-ranked authors (later settled by the rank rule and fixed on the branch in `cb1475b`); upload init without a channel (L14); the LAN candidate filter (L20).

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
- Narrowed: closing an SFU media room becomes owner-only. The plan also refused it to the owner for a DM or group call; Answer 28 (2026-12-10): a DM or group media room is hidden from everyone outside the chat, and is closed only from inside it, by either person in a DM or by the group's owner in a group; server rank adds nothing there.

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

### Answers to the numbered questions (owner, 2026-12-10)

The owner answered the 45 numbered questions in three replies on 10 December. Every question was settled then except 32, which waited for a guardrail design; the owner chose one in the fifth reply, below the table. The questions are the checked list in `docs/audits/evidence/2026-12-authz/results/owner-questions.json` (`check:questions`). Many answers were sentences, not letters, so each row gives the reading this work builds from. "Agent's reading" marks a reading that goes beyond the owner's literal words; the owner can correct it.

Built so far: rows 28, 27 and 29, on this branch only (not merged, not deployed), in commits `ba29587` to `99d2eb1`. Row 28: `ba29587`, `5978a50`, `c07043d`, `5fe9989`, repaired in `0c53eb4`, `f7ca5ca` and `476ae6d`. Row 27: `655da31`, `1e714e2`, `85110c6`, repaired in `cc6161b`. Row 29: `3f0a147`, with the same privacy fix on the other bot settings routes in `99d2eb1`. The evidence is server contract tests and frontend unit tests; nobody has tried any of it in a real browser or on a second device. Details are in the report's section [The owner's answers to questions 28, 27 and 29](../audits/2026-12-authorization-adjudication.md#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december). No other row is built yet.

One instruction runs through the answers: Wabi is free software run by many kinds of community, so several rules should be a setting the owner chooses, with a safe default, not one fixed rule.

| No. | Answer as read | Kind |
|---|---|---|
| 1 | Guest access is off until the owner switches it on. A server that never saved the setting becomes off. | as recommended |
| 2 | Both. Whoever closes guest access (or turns on invite-only, closed or raid mode) chooses between signing guests out at once and a gentler notice that tells guests the server is closing to them and asks them to register. Agent's reading: the gentler choice still ends guest logins after a stated grace time. | choice at the moment of closing |
| 3 | Guests cannot ring a person directly. They can still join voice channels they are allowed into. | as recommended |
| 4 | Registered members only: guests cannot start, pause, cancel or take over a project assistant's work. Answered in the owner's second reply on 10 December. | as recommended |
| 5 | Default: guests cannot change Lore files, even when Lore is "open". A setting lets the owner or admins allow it. | setting |
| 6 | Guest votes on forum posts are blocked. | as recommended |
| 7 | Guests may link a picture or banner. It is removed when the guest leaves. The owner can switch guest pictures off, and the owner or admins can set the generic guest picture and banner. | setting |
| 8 | Helper machines and their addresses are shown to registered members only, not guests or bots. | as recommended |
| 9 | A setting. Agent's reading of the default: refuse look-alike names and list existing clashes for the owner; the owner can relax it to exact copies only. | setting |
| 10 | The member is told that staff reset their password, and a record is kept (second reply). The admin reset stays the recovery path, because Wabi has no email on purpose. Stored-data change through the versioned path. | as recommended |
| 11 | Making an admin, and creating, renewing or giving channels to a bot, asks for the password again. | as recommended |
| 12 | Notifications to that person's devices stop after a ban, password reset or sign-out everywhere. The owner checks it on a real phone. | as recommended |
| 13 | A channel mute belongs to one channel and stops every kind of posting that channel offers. A timeout is the next step (all channels), then a ban. Agent's reading of an answer phrased as a question. | as recommended |
| 14 | Only moderators and above post in Announcement channels. | as recommended |
| 15 | With the admins switch on, admins can also time out and channel-ban each other. This replaces the cautious default recorded on 9 December. A restriction the owner placed on an admin is still lifted only by the owner. | changed from the default |
| 16 | A setting. Agent's reading of the default, from the owner's view that staff should not fight their own structure: the word filters skip admins as they skip the owner. Stricter choices: block an admin's message only, or apply the full rule as for members. | setting |
| 17 | Moderators keep seeing every report, as today. A setting chooses who handles reports: moderators and admins (default) or admins only. | setting, default unchanged |
| 18 | A staff member cannot open a report about their own message: they do not see who reported them and cannot close it. Agent's reading. | as recommended |
| 19 | A moderator's mute or deafen of one person carries into breakout rooms. A mute that comes only from the room's mode clears in a breakout. A person's own mute and deafen stay as they set them (second reply). | as recommended |
| 20 | A server-muted person can send nothing: microphone, screen share and camera, on both relays. Idea recorded, not built: an "ask to speak or share" mode for organised meetings. | as recommended |
| 21 | A setting on the room: who may still speak when it is listen-only. Agent's reading of the default: the owner and admins. | setting |
| 22 | Left to the agent's judgement: bots get no relay password and its life drops to about two hours. Planning must show that long calls keep working. | recommendation accepted |
| 23 | Everyone in a private chat or group can pin. Idea: a group leader who controls a group; planning checks whether groups already have a creator who could hold that, otherwise it is recorded only. | as recommended |
| 24 | Deleting a private chat removes it for the person who deleted it only, and it does not come back for them; the other person keeps their history until they delete it or it expires. Deleting a single message is different: that erases the message on the server for everyone. Expired messages never return on reopen, a defect fixed regardless. Nothing reaches into another person's device (second reply). | changed from the recommendation |
| 25 | A per-person setting: who may send me file offers. Anybody, people I share a DM or group with, or nobody. Agent's reading of the default: people I share a DM or group with. | setting |
| 26 | A toggle. Agent's reading: per chat, off by default, set by the people in the chat; a bot's notes, drawings and album items are logged as bot activity. | setting |
| 27 | The owner may remove a file stored on the server inside a private chat they are not in, after a confirm that names the chat, with a log entry. As built: the confirm names the chat (for a DM, both people's names), and a line naming the owner, the file and the chat id is written to `private_file_removals.jsonl` in the data folder before the removal; if that line cannot be written, nothing is removed. The line records an attempt, not proof the removal finished, and whoever runs the machine can read or edit it. The confirm covers files uploaded to that chat; a file uploaded elsewhere and then linked in a DM is not caught. Admins can still see the names and chat ids of files uploaded to private chats in Admin > Storage, but cannot remove them. A direct person-to-person transfer must stay invisible to the owner and staff in the app; whoever runs the machine can always observe what passes through the server (below). The file itself goes directly between the two people, or through a TURN relay if one is set up, encrypted. The encryption keys are agreed through the server's own signaling (the offer and answer pass through it unchecked), so this protects against onlookers on the network, not against a server operator who deliberately alters the offer; it is not independently verified operator-blind encryption. The offer passes through the server: its file name, size, the sender's account and name, and the connection details with network addresses go only to the recipient's connection. The server does not store them, list them, or show them to staff in the app. At the default log level they are not logged; if whoever runs the machine turns on trace logging (RUST_LOG=trace), the WebSocket library writes every message, these included, to the daily log file `logs/wabi-server.log.<date>`. | as recommended |
| 28 | Private calls are hidden from staff outside them in the app, and only people in the chat end them: a DM's or group's media room is closed by either person in a DM or by the group's owner in a group, and a saved call is ended by its host or the group's owner. Server rank adds nothing there; in a group you joined but did not create, you cannot close its media room. Still visible: the node page counts media rooms per helper node, private ones included, as numbers only; a server-wide ban still removes that person from a private call. Whoever runs the machine can read `media_rooms.json`, `job_queue.json`, saved call records in the database, and the server log, which names call rooms by both account numbers at the normal level; helper machines receive the chat id in the jobs they run. The owner judged this more serious than its place in the list suggested, so it is built first. A "stop all calls" emergency button was raised and doubted by the owner; recorded, not built. | as recommended, first in order |
| 29 | The owner's bot channel list names only ordinary channels and gives the DMs and groups the bot is in as one number. There is no bot settings page; no screen calls this list. The owner receives the bot's key when creating or rotating it, and with that key can act as the bot and see the names and messages of every DM and group it is in; that cannot be hidden from the key holder. The bot's audit log (owner-only, no screen) still lists the chat id of each post, and a DM's id shows both people's account numbers. | as recommended |
| 30 | A wiki page is deleted by its author or a moderator and above. | as recommended |
| 31 | Record who added each album item, so the person who added it can take it out. Stored-data change through the versioned path. | as recommended |
| 32 | Design first. The owner's direction: members stay free to pick their own bot or harness for their own requests, and nobody's paid AI allowance should be used up by others. Agent's reading of the minimum: only the requester or an admin moves a request to another bot; others may pause or cancel. A guardrail design for AI use returns to the owner before anything is built. | design first |
| 33 | No change. The owner sees it as a social matter; admins and the owner are never shut out of a project on the server. | no change |
| 34 | No change: anyone granted the lock right in the project may break a lock. | no change |
| 35 | Left to "standard GitHub conduct": bringing back an unlinked project, or importing over an empty one, needs Lore admin rights. | recommendation accepted |
| 36 | No change: a Lore manager the owner appointed keeps that power. | no change |
| 37 | No change: a bot with the right may approve, reject or merge. Agent's note, not built unless asked: GitHub does not let anyone approve their own change, and the same rule could apply here to people and bots. | no change |
| 38 | Left to the agent's judgement after an explanation: the fingerprint address serves signed-in people and helper machines only. The owner's reply said "28"; it is read as 38 from its place in the list and its wording. | recommendation accepted |
| 39 | Signed-in people only. A guest is signed in, so a guest still sees the set-up. Agent's reading. | as recommended |
| 40 | A setting: show the Reference Desk before sign-in, or only after. Agent's reading of the default: before sign-in, labelled "visible to anyone". | setting |
| 41 | Both. A room behind a role is hidden from people who cannot open it, unless members can pick that role themselves; the role then says which rooms it opens. | combined |
| 42 | Everyone is signed out after an older backup is restored. | as recommended |
| 43 | Left to the agent's judgement: the experimental copy server does not receive the login key; the operator sets it by hand on a switch-over. | recommendation accepted |
| 44 | Left to the agent's judgement after an explanation in chat: the emergency console commands get their own local-only door. The build must not leave the owner without a working recovery path, and the owner changes how they run those commands once. | recommendation accepted, needs the owner's hands |
| 45 | The tunnel answers only the Wabi app by default. A switch on the person's own computer opens it to other programs for people who want that; the published default stays closed (third reply, 10 December). Other programs then reach the Wabi server only, because the pipe leads nowhere else. It cannot be built or checked in the sandbox: the owner tests it on real desktops. | setting, default closed |

Question 46 (the resumable upload chunk route): the owner put upload reliability first. Require the account that started the upload only if the plan shows that this cannot break or interrupt an upload from any current client; otherwise leave the route as it is and say why.

Deleting a whole community channel: a setting the owner changes, so one owner can keep it to themselves and another can leave it to staff. Agent's reading of the default: owner only, as rank rule 5 implies; the owner can open it to admins.

#### Choices the agent took where the owner's words left room (2026-12-10)

The planning round's checker compared every plan with the owner's own words and listed the places where a plan needed a choice the owner had not stated. These are the choices the build uses. Each is the agent's, not the owner's, and the owner can change any of them.

- Defaults of new settings. A setting nobody has saved yet behaves as the owner said, or as the server behaves today: guests may link a picture (7), the word filters skip admins (16), moderators and admins handle reports (17), the Reference Desk is shown before sign-in with a "visible to anyone" label (40). A settings file that is unreadable or malformed never widens access: the server takes the strict side or refuses.
- 2: the gentler notice still ends guest logins when its grace time runs out; "sign guests out now" is the preselected choice.
- 3: a guest may answer a call a member places to them and may join a group call already running in a chat they belong to. A guest cannot place a call.
- 8: guests still receive the relay addresses they need to join a voice channel.
- 9: only the owner sees the list of look-alike names and only the owner relaxes the check.
- 10: the record of a staff reset is kept in a file beside the settings files, not in a WabiDB record, so no stored record changes. This corrects the "versioned path" wording in row 10.
- 16 and channel deletion: both settings are changed by the owner only, with no second password prompt.
- 18: a fixed rule, not a setting. A staff member sees nothing of a report about their own message.
- 21: the choice is by rank for now: nobody, the owner and admins, or moderators and above. Naming particular roles or people as speakers is recorded as a later step.
- 22: bots stop receiving a relay password now. Shortening its life to about two hours waits, because proving that a long call survives needs a real relay server, which the sandbox does not have.
- 25: the middle choice is "accepted friends", the owner's own word; Wabi already has friend requests. It is the default.
- 31: people who can see an album can see who added each item.
- 35: linking a repository name over an existing project also needs Lore admin rights, the same class of take-over.
- 42: restoring a live checkpoint also signs everyone out.
- 44: when an operator secret is set and the operator door cannot open on its port, the server refuses to start and says which port, so the emergency commands are never silently missing.

Small questions still open with the owner: whether a group can be set so only its leader pins (recorded with the group-leader idea); how long the gentler guest notice waits before guests are signed out (ten minutes suggested); what a server ban placed from a report does when its target is a guest.

Fourth reply (owner, 2026-12-10), on three follow-up questions from the private-chat build step:

- Bot activity log and private chat ids: "setting for privacy vs record". A setting the owner changes: private chat ids in the bot activity log are masked, or kept as a record. Agent's reading of the default: masked, because the owner called private chats private in answer 28 and a DM's id contains both people's account numbers; a settings file that cannot be read masks.
- Closing a group's media room: "a + all leave". Only the group's owner closes it, as built, and a private chat's media room also closes by itself once everyone has left it. Agent's reading: a short empty period comes first, so a dropped connection that returns does not end the room; the planning round sets the length from the code.
- Who may add call helper machines: "we need an admin dashboard, same logic as before". Agent's reading: a setting the owner changes, like the others, between the owner alone and the owner with admins. The default stays the owner with admins, which is what the server does today and what the owner said about hosting powers on 9 December; a settings file that cannot be read takes the strict side, the owner alone. The control says that a helper relaying a private call can see who is in it.
- The admin dashboard: the owner asked for one. Agent's reading: one place in the existing admin area where the owner sees every rule they can set, its current value, its default and who may change it, without a second copy of any control (`AGENTS.md`, "one obvious control path"). A read-only planning round maps the admin area and the settings already planned before anything is built.

Fifth reply (owner, 2026-12-10): "1a 2a 3a 4a5a 6unsure, open to either. 7a 8a 9github protocol", on nine follow-up questions. Option (a) was the agent's recommendation each time.

| # | Question | Answer |
|---|---|---|
| 1 | The guardrail design for question 32 | (a): only the member who asked for assistant work, or staff above them, moves it to another bot; and a bot can be marked as paid for by one member, after which it works only for that member and for projects they share it with. No per-member daily limit. |
| 2 | Does a timeout apply where it was given, or everywhere | (a): everywhere. Agent's reading: every community channel; private chats are not touched, because server rank gives no power there (rank rule 7). |
| 3 | What members may still do in an Announcement channel | (a): read and react, nothing else. |
| 4 | Do admins keep seeing the names and chat ids of files stored in private chats (Admin > Storage) | (a): no. The owner still sees them, because answer 27 lets the owner remove such a file. |
| 5 | When a hidden room is deleted or its access rule changes, who is sent its id | (a): only people who could see the room. Everyone else gets at most a bare "refresh your room list" signal. |
| 6 | Are guests told live of staff actions on named members (bans, role changes, voice mutes) | The owner was unsure and open to either. Agent's choice: registered members only, the recommended answer; it can be reversed. |
| 7 | How much of the live member list a guest receives | (a): only members in rooms the guest shares. |
| 8 | Does signing one device out close that sign-in's other open tabs | (a): yes. Other devices are left alone. |
| 9 | Are the Lore role settings pushed to everyone when they change | "github protocol". Agent's reading: on GitHub a project's access settings are shown to its admins only and everyone else sees their own access, so admins receive the settings and everyone else receives only a signal that something changed. |

These release the held question-32 tasks and the held Announcement task. A read-only planning round re-checks those against the current code and plans the rest before anything is built.

Ideas the owner raised on 10 December, recorded and not built: an "ask to speak or share" mode for meetings; a group leader; a "stop all calls" emergency button (the owner doubted it); a way to recover an account without email that does not depend on persuading an admin (the owner is looking for a non-invasive one); guardrails so one person's AI allowance is not used up by a group. Also recorded: private access carrying other services, such as remote control of other computers, which the owner has a use for. `docs/plans/2026-09-01-tailcat-private-access.md` lists service targets beyond the Wabi server as a rejected direction, so this needs the owner to reverse that and a design of its own (which services, and which key may reach which machine).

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
