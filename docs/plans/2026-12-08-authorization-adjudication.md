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

Updated 2026-12-08, start of the third usage window. A window has paid for about 45 minutes of agent work (roughly 50 Opus agents) before the limit cuts it off; finished agents are kept and the cut-off ones are re-run from the journal.

| Step | State |
|---|---|
| Guard model | Done. `docs/audits/evidence/2026-12-authz/guard-model-primer.md` |
| Leads | Done. 27 checked: 19 real, 2 real but deliberate, 6 not real. `results/leads.json` |
| Lead fixes | 4 of 10 groups committed, each with a test that failed first: album deletes (`da74b14`), message authorship by account id (`4922788`), incident updates (`34b47a2`), administrator hierarchy (`1c2e1fe`). Remaining: bots, recording-presence broadcast, voice relocation, operator forwarding headers, two small hardening items, eviction gaps. |
| Units | 50 of 60 adjudicated, 446 entry points: 369 sufficient, 37 public by design, 25 insufficient, 9 uncertain, 6 not in a production build. `results/rows.json` |
| Unit findings | 123, of which 23 are classed as vulnerabilities. 8 of those restate a lead and take its verdict (`same_as` in `results/findings.json`); 15 are being verified against the current code. The 100 hardening and design notes are not verified yet. |
| Fence, full suite | Not started. |
| Sweeps, report, review | Not started. |

The fix chain now continues by itself past the leads. After the default-deny fence it asks one planning agent to sort the verified unit findings into "fix now" and "owner decides", fixes the first kind one at a time under the same rules, and only then runs the full suite. A finding goes to the owner, unfixed, when its fix would change a persisted record, change behaviour a doc or test describes as intended, need a real device or browser to validate, or need more than a small client change.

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
