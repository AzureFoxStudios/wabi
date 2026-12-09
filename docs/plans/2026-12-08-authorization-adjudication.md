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

Updated 2026-12-08 17:10 UTC, during the third usage window; the Fence, Full suite and Running now rows were corrected 2026-12-09 for the fence routes settled in `d1cdd52`. A window has paid for roughly 8 million agent tokens (about 50 Opus agents); finished agents are kept and cut-off ones are re-run from the journal.

| Step | State |
|---|---|
| Guard model | Done. `docs/audits/evidence/2026-12-authz/guard-model-primer.md`. Written before the fixes below, so the code wins where they differ. |
| Leads | Done. 27 checked: 19 real, 2 real but deliberate, 6 not real. `results/leads.json` |
| Units | Done. All 60 adjudicated, 528 entry points: 426 sufficient, 43 public by design, 25 insufficient, 25 not in a production build, 9 uncertain. `results/rows.json` |
| Unit findings | 136. All 23 classed as vulnerabilities are confirmed: 8 restate a lead (`same_as`), 15 were verified against the current code. The 113 hardening and design notes are not verified yet. |
| Fixes | 20 groups committed, each with a regression test that failed first: 10 from the leads (`da74b14` to `7fd5a10`) and 10 from the unit findings (`1c9922a` to `e10318d`). |
| Fence | Added in `3783de3`: `tests/authz_default_deny_contract.rs` probes all 377 routes in `docs/audits/authz-routes.json` with no credential. It first failed on purpose on six routes that answered anonymously with no stated intent. `d1cdd52` closed `GET /payments/donations` and `GET /places` to anonymous callers and listed the other four (`GET /addons`, `/addons/{id}`, `/blobs/{hash}`, `/blobs/{hash}/meta`) in `OPEN_PENDING_OWNER_DECISION`, which is not an approval: they are the owner items "the public add-on list (F-08)" and "anonymous blob download by hash" under "Not asked, left unchanged" below. The fence now passes and prints those four on every run, so a red fence is a real regression: a new route open to anonymous callers, or a listed route that started refusing. |
| Full suite | After the 20 fixes: 1182 passed, 13 failed. Twelve were the sandbox-only failures in `.agents/skills/wabi-run-tests/SKILL.md`; the thirteenth was the fence, which now passes (see above). No regression. Counts after the later rounds wait on the next full run. |
| Running now | One workflow: the seven owner-approved fixes, one at a time (the six fence routes are done, as above); then 14 whole-server sweeps on the fixed code (two rounds each at most), triage against what is already known, verification of what is new, a third fix round, and the full suite again. |
| Still to do | Check the 113 hardening and design notes and the 9 uncertain rows; refusal tests for sensitive handlers that have none; the report; the final review. |

Left for the owner by the fix rounds, beyond the table below:

- Push subscriptions outlive a password reset, token revocation and a server ban (`push-messages#2`). Closing it touches the stored push records and needs real push delivery to validate.
- A non-owner admin can demote a peer admin through `assign-role` and then ban them (`sio-wiring-handlers-1#1`). Refusing it conflicts with an existing test of concurrent admin role changes, so the intended rule has to be stated first.
- Smaller follow-ups each fix agent reported are kept in the workflow journals and go into the report.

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

Read as the rules below. They only ever add refusals; they never give a power to an account that lacked it.

1. The ladder is owner, admin, moderator, member, guest. A bot holds no staff rank.
2. A staff power used on another account, or on something that account wrote or owns, works only when the actor strictly outranks that account. Equal rank is refused: an admin cannot act on another admin, a moderator not on another moderator. Nobody can use a staff power on the owner. The owner can use every staff power on anyone.
3. Lifting a restriction (unmute, undeafen, unban, ending a timeout) is a staff power on the restricted account, so the same comparison applies. A muted admin cannot lift a mute the owner placed, and neither can another admin.
4. Granting or removing a role needs both: the actor outranks the target as it stands, and the role is below the actor's own rank. Only the owner makes or unmakes an admin.
5. An action that reaches everyone at once (for example revoking every session) and would hit accounts of equal or higher rank is for the owner only.
6. Unchanged: what an account does to itself or to its own content, ordinary member features, and reading. Server rank gives no new power inside a DM or group.

This settles the two items left for the owner below (an admin removing another admin's role through `assign-role`; lifting a voice mute without a rank check) and the rank questions among the sorted notes. It is applied in its own round: a read-only map of every staff power first, then fixes one at a time with a failing test first.

Not settled by this, still listed as questions: what guests may do, what bots may do in DMs and groups, what admins may see of private conversations, who may issue helper-node and bot credentials, the Lore defaults, the anonymous routes, and whether a lower rank may undo a decision a higher rank took about a member below both.

Ideas the owner raised, recorded and not built: an optional mode, off by default, in which admins can vote to replace an owner (off by default because a corrupt set of admins could abuse it); the owner's options to move the hosting or stop hosting; a full teardown was judged overreach toward the people running anchors.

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
