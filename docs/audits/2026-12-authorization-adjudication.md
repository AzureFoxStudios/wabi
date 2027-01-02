# Authorization audit of wabi-server, December 2026

| | |
|---|---|
| Dates | 8 to 9 December 2026 |
| Branch | `claude/bold-pasteur-gfch5s` |
| Code described | commit `d6d4651` (the head of the branch when this report was assembled) |
| Updated | 10 December 2026. The section [After the report: the round of 10 December](#after-the-report-the-round-of-10-december) describes the later commits `f198aae` to `b1ad0ef`. `014efec` wrote your answers to the numbered questions into the plan. The answers built since then are described in [the owner's answers to questions 28, 27 and 29](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december) (`ba29587` to `99d2eb1`) in [build round 8b1](#build-round-8b1-10-december) (`c60fe40` to `8787575`) in [build round 8b2](#build-round-8b2-11-december) (`5735d8c` to `2edcfc5`) and in [build round 8c1](#build-round-8c1-11-december) (`b0cf1ca` to `14d06fb`). |
| State | Written on a branch. **Update 22 December 2026:** the branch up to `f07d419` was merged into `main` in pull request 436 (`cbada74`) and runs on the owner's live server since that day; most of it was already running there since 16 December. Where a section below says "on the branch", "not merged" or "not deployed", it says what was true when it was written. Work after `f07d419`, such as the LiveKit removal on the server and the repairs of 22 December, is on the branch only. No human security review and no checks on real devices have been done. |
| Who did it | AI agents. Suspected holes, fixes and repairs were checked by independent AI second readers. No human security reviewer has checked any of it. |
| Where tests ran | A sandbox (a closed test machine), not a real server. Nobody has looked at any screen in a real browser or on a real device. |

## Summary

**What was asked.** For every way into the server, can someone reach it who should not? A way in (an "entry point") is an HTTP route, a Socket.IO event (a named message on the app's live connection) or the `/ws` WebSocket (a second kind of always-open connection between the app and the server).

**What was looked at.** 528 entry points, in 60 groups of related handlers (a handler is the code that answers one kind of request). The verdicts: 426 sufficient, 43 public on purpose, 25 insufficient (entry points with a hole), 25 not part of a production build, and 9 uncertain. Fourteen whole-server sweeps and six extra hunts looked for kinds of mistake that cross many handlers.

**What was found.** A hole counts as confirmed when a second, independent AI reader tried to prove it wrong and could not. Confirmed holes came from five sources. 19 of the 27 early leads were real. The 60 groups found 23; 9 of these were the same as 8 of the early leads. The sweeps found 20 new ones. Sorting the smaller notes found 8 more, and the extra hunts found 5. No hole was rated high; each was rated medium or low, or not rated. The most serious:

- A non-owner admin could reset another admin's password and sign in as them (L03).
- Someone who took over a freed username could edit or delete the earlier owner's messages (L10).
- A member could speak in a voice room set to listen-only (sio-voice-channels#1).
- A user of Lore (an optional add-on that keeps a channel's files and their history) could link, clone and push to the Lore project of a channel they were not in (lore-1#1).
- A guest could publish any file to the server's public uploads through whiteboard routes (guest-reach#1).
- The bundled TURN call relay (a server that carries call traffic when two devices cannot connect directly) would relay any account to private addresses on your own network (execution-proxy#5). This one stayed open longest: since build round 8c4 the relay's configuration refuses such addresses (`c117b1e`, on the branch); nobody has tried it against a real relay.

**What was fixed, and how it is held in place.** Of the 25 insufficient entry points, 24 are fixed on the branch and 1 is partly fixed. These count entry points, not holes. Counting holes instead: the first pass (the early leads, the 60 groups and the sweeps) is listed in 65 rows. Of those, 58 are fixed (push-messages#2 only in build round 8c2, the operator commands behind a same-machine proxy, L19, only in build round 8c3, the TURN relay, execution-proxy#5, only in build round 8c4, in the relay's configuration and not tried against a real coturn), 4 are partly fixed (one of them, LiveKit, only since 22 December and on the branch only) and 3 are open. The later rounds (sorting the smaller notes, and the extra hunts) confirmed 13 more holes. Of those 13, 5 are not fully fixed. One of them, policy-bypass#2, is also a first-pass row. Each fix came with a regression test: a test meant to fail on the old code and pass on the new. For all but a few, the fix record says it did. Independent reviewers then read the fix commits. They reported 145 problems, and a second reader confirmed 129. Three were rated high by both the reviewer and the second reader (a fourth only by the reviewer). All three were found in fix commits. Two were fixes that left a way round, and one was a new fault a fix added: a lock-order hang (two parts of the server each waiting forever for the other; x-locks-and-awaits#1, repaired in `32b75fc`). 74 repair tasks followed: 68 fixed, 4 partly fixed, 2 changed nothing. A "fence" test now sends a request with no sign-in to every route in the list of 377 production API routes that is switched on in the test build (364 in the full test run). Each must refuse unless it is listed with a reason. The rest are only checked to be switched off (absent, or for the field pilot since build round 8b2, refusing a caller with no credential), and 1 duplicate is skipped. Another test lists every call of the named rank helpers (small functions that compare two people's rank). The last full server test run of the audit itself had 1410 passed and 13 failed: 12 fail only in this sandbox, and 1 timed out. The run after the round of 10 December had 1443 passed and 13 failed: the same 12, and 1 new test that failed by chance while connecting. That failure came from the tests' own connection helper, not from the server, and the helpers were fixed (`36435a1`, `1ca43db`). The next full run, at `7fe6412`, had 1446 passed and 12 failed, all 12 on the sandbox-only list. The run at `99d2eb1`, after the owner's answers to questions 28, 27 and 29 were built, had 1458 passed and the same 12 failed. The run at `8787575` after build round 8b1 had 1473 passed and 13 failed: the same 12, and one older test that a change in that round broke (`community_voice_never_relays_p2p_call_signaling`); build round 8b2 fixed that test. The run at `2edcfc5` after build round 8b2 had 1495 passed and 13 failed: the same 12, and a test that lists every call of the rank helpers, which was out of date after two helpers were renamed in that round's repairs (`every_rank_helper_call_is_classified`; see [build round 8b2](#build-round-8b2-11-december)); build round 8c1 brought it up to date, and the run at `14d06fb` had 1504 passed and only the 12. The run at `dd7342c` after build round 8c2 had 1559 passed and only the 12 (see [build round 8c2](#build-round-8c2-11-december)). The run at `4922d76` after build round 8c3 had 1599 passed and only the 12 (see [build round 8c3](#build-round-8c3-11-december)). The run at `e5af214` after build round 8c4 had 1606 passed and only the 12 (see [build round 8c4](#build-round-8c4-11-and-12-december)). The latest, on the code of `05f76c7` after build round 8c5, had 1617 passed and 13 failed: the 12, and one socket timeout under load that passed 5 of 5 runs alone (see [build round 8c5](#build-round-8c5-12-december)).

**What you decided.** On 8 December you chose to change seven behaviours, such as making an admin re-enter their own password before resetting a member's. All seven are fixed on the branch. On 9 December you set the rank rule: owner, admin, moderator, member, guest, and staff powers work only on a strictly lower rank. A map made 136 entries for staff powers (things only staff can do to another person or their content; some entries describe the same power twice). 84 broke the rule, and 78 of those were changed on the branch. You also approved one switch, "Admins can act on other admins". It is built on the branch, off by default, and only you can turn it on.

**What happened after the report.** On 10 December more work was done on the branch; see [After the report: the round of 10 December](#after-the-report-the-round-of-10-december). A second AI reader checked the 18 findings and 3 review problems that had none: 11 findings are real (10 still open, mostly waiting for your decisions), 3 findings and the 3 problems were already fixed, and 4 are not a problem. A message the app sends right after connecting could be dropped by the server; a second reader confirmed this, and it is fixed on the branch, together with an older and worse bug found next to it that let any signed-in client freeze sign-outs, bans and credential checks for the whole server. Twelve smaller gaps were fixed too. An AI review of the round confirmed 16 problems, including one new lock hang, and all 16 were recorded as repaired. The repository's private-details check passes again. You also answered the numbered questions. The answers built so far are questions 28, 27 and 29; then, in build round 8b1, questions 38, 18, 20, 11, 8 and 4, the bot part of 22 and the server part of 6; then, in build round 8b2, question 39, the message part of 14, 30, 35, the first part of 45 (the desktop forwarder's own check), and 46 (left as it is, as you allowed); then, in build round 8c1, question 1 (guests off until switched on), your fifth reply's answer 4 (admins outside a private chat no longer see its files in the admin file lists), and the agent's line that a same-network route for a media room goes only to a call helper; then, in build round 8c2, the server part of questions 2 (guests signed out when guest access closes), 9 (look-alike names refused, strict only), 10 (staff resets recorded, no screen yet) and 12 (push stops after a ban, reset or sign-out), question 24's defect (expired messages never return on reopen), your fifth reply's answer 8 (sign-out ends that sign-in, on the server and in the terminal client) and your U2 answer (a reused refresh token ends only its own sign-in); then, in build round 8c3, questions 42 (a restore signs everyone out), 43 (the experimental copy never receives the sign-in key) and 44 (the console commands get their own local-only door); then, in build round 8c4, your sixth reply's answer 13 (private access for registered members only), the server's check for your seventh reply's P1 (a banned or switched-off member's devices are left off private access, so far only when its listener starts), its P2 (one plain message when another account holds a computer's key) and your ninth reply's F3 (the setup scripts' call relay, and the relay refusing private addresses); see [the owner's answers to questions 28, 27 and 29](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december), [build round 8b1](#build-round-8b1-10-december), [build round 8b2](#build-round-8b2-11-december), [build round 8c1](#build-round-8c1-11-december), [build round 8c2](#build-round-8c2-11-december), [build round 8c3](#build-round-8c3-11-december) and [build round 8c4](#build-round-8c4-11-and-12-december); then, in build round 8c5, the restore guide for 42, the console door's limits and warnings under 44, and your sixth reply's 14 (the relay's address only after sign-in) and 16 (already so, now pinned by a test), see [build round 8c5](#build-round-8c5-12-december); then, in build round 8c6, repairs to F3 (`scripts/launch.sh` reads relay lines as Compose may and never prints a refused value, and the relay also refuses the IPv6 spellings of private addresses) and the recommended side of N2, which you have not answered (calls where both people need the relay work again on a Docker install), see [build round 8c6](#build-round-8c6-12-december). The other answers are not built.

**What is still open.**

- 45 questions only you could answer, plus one found at the end (question 46). Each has a recommended answer (a). On 10 December you answered them; your answers are written down in the plan (`docs/plans/2026-12-08-authorization-adjudication.md`). Your later replies the same day settled questions 4, 10, 19, 24, 38, 45 and 46 as well. The questions that wait now are listed in section 3 of [the handover](../plans/2026-12-12-authorization-build-handover.md). When this was written, three small follow-up questions listed in the plan still waited; build round 8b1 raised four more, which you answered on 11 December, build round 8b2 raised four more and one choice for you to confirm, build round 8c1 raised three more (you answered them in your ninth reply), build round 8c2 raised two more, build round 8c3 raised four more, build round 8c4 raised four more, build round 8c5 raised three more, and build round 8c6 raised two more and asked N2 again (you answered it on 12 December: a). Most answers are not built yet; the ones that are built are named in the paragraph above.
- Three holes from the first pass are open with no fix. A fourth, people who lost access staying in a call on the experimental LiveKit relay, is partly fixed since 22 December, on the branch only and not tried against a real LiveKit server. The TURN relay above is fixed on the branch since build round 8c4, in the relay's configuration, and not tried against a real relay. Phone notifications that outlived a ban or sign-out (push-messages#2) are fixed on the branch since build round 8c2, not yet tried on a real phone. Three more are only partly fixed (the operator commands behind a same-machine proxy, L19, are fixed since build round 8c3), and 4 more holes from the later rounds are not fully fixed (see the table at the start of "Known gaps that are not fixed").
- Any admin can still delete a whole community channel, including channels you created. This breaks the rank rule and was not fixed. What you need to do: confirm that whole-channel delete should become owner-only, as rule 7 of your rank rule suggests. It is filed in the backlog as part of B-22, but no fix is planned yet.
- A new test, `concurrent_opposing_parent_changes_cannot_store_a_parent_loop`, failed by chance while connecting (once in a full run, and 1 of 9 runs alone). The cause was in the tests' connection helper, not the server: it expected the "connected" reply on its own, but a routine ping can arrive before it or together with it. The helpers in 10 test files were fixed (`36435a1`, `1ca43db`). After that the test passed 90 runs in a row and the next full run had no failure off the sandbox-only list. The same helper inside the server's own unit tests (`src/socketio/shared.rs`) was fixed later in `b2812b7`, and in build round 8b2 it was changed to use the same reader file as the other tests instead of a copy. The earlier suspected cause of a timeout, a message dropped right after connecting, was confirmed by a second AI reader and is fixed on the branch (`da03c70`).
- The add-on list, one add-on's details, the Lore status probe, the payment access policy and the field pilot probe no longer answer callers without a credential, and the Steam sign-in return address answers the same whether Steam is on or off: your answer to question 39, built on the branch in `9f574d5`, `16a2aed`, `b0b93d9` and `2edcfc5` (not merged or deployed). A server built without Lore still answers 404 on the Lore probe, so anyone can still tell whether Lore is compiled in. File download and file details by fingerprint (a file's SHA-256 hash) now need an account credential or a paired blob-cache helper machine's node credential (your answer to question 38; built on the branch in `bf11fda`, not merged or deployed; still no per-room check).
- GitHub's automatic checks (CI) ran on 13 December on pull request 435's head `4573741`: 25 passed, the whole Rust test suite among them, 3 were skipped and 3 failed, none because of that pull request (see [its review](2026-12-13-pr-435-review.md)). One of the three, the office browser test, failed because of this branch and was repaired in `d06ae5b`. They ran again on 22 December on pull request 436's head `adff8ad`: 31 passed, 3 were skipped, one macOS check had not started when the pull request was merged, and GitHub's code scan failed; its findings were not read for this report.
- Backlog item B-13 (a human review of the November REVIEW rows) is not met. The matrix still shows 82 HTTP and 29 Socket.IO rows marked REVIEW, because the script that builds it searches for keywords and does not read the verdicts.

**What to do next.**

1. Answer the questions that still wait. The current list is section 3 of [the handover](../plans/2026-12-12-authorization-build-handover.md); the older lists are (three in the plan, the [new questions from build round 8b2](#new-questions-for-you-from-build-round-8b2) the [new questions from build round 8c1](#new-questions-for-you-from-build-round-8c1) the [new questions from build round 8c4](#new-questions-for-you-from-build-round-8c4), the [new questions from build round 8c5](#new-questions-for-you-from-build-round-8c5) and the [new questions from build round 8c6](#new-questions-for-you-from-build-round-8c6)), confirm or reverse the agent's choice for the Lore status probe (question 39), and check the agent's reading of your answers in the plan.
2. Do the checks in [Before any deploy](#before-any-deploy) on a real browser and real devices. A real two-device call and the admin password reset screen matter most.
3. Read the switch's warning again and approve it or change it; it differs from the wording you approved. It is shown under Admin › Roles. The English text is in `frontend/src/lib/i18n/locales/en.json`, keys `rnp.peer_warning` (what you see) and `rnp.peer_warning_admin` (what other admins see). Have someone who reads Spanish and Thai check `es.json` and `th.json`.
4. Get the automatic checks (CI) to run on the newer part of the branch.
5. Only then decide whether to merge the newer part. (The part up to `f07d419` was merged on 22 December.)

**How far to trust this.** It is careful, but it is AI work checked by AI. No human security reviewer has read it. The tests ran in a sandbox. The fence only tries callers with no sign-in. 18 findings from the extra hunts and 3 review problems had no second reading until 10 December; that reading is recorded in this report, not in the evidence files. Most repairs were not reviewed again; they rest on their own tests. The encryption itself was not reviewed: new-room encryption stays experimental and is not independently verified or operator-blind (operator-blind would mean the server's operator cannot read the messages). Treat "fixed" as "fixed on the branch, with a test", nothing more.

## Contents

1. [Summary](#summary)
2. [How the audit was done](#how-the-audit-was-done)
3. [The verdict for every way in](#the-verdict-for-every-way-in)
4. [What was wrong and what was fixed: the first pass](#what-was-wrong-and-what-was-fixed-the-first-pass)
5. [What was wrong and what was fixed: later rounds](#what-was-wrong-and-what-was-fixed-later-rounds)
6. [Who can do what to whom: the rank rule and the admins-on-admins switch](#who-can-do-what-to-whom-the-rank-rule-and-the-admins-on-admins-switch)
7. [Second opinions: the independent reviews and repairs](#second-opinions-the-independent-reviews-and-repairs)
8. [How the fixes are held in place: the tests](#how-the-fixes-are-held-in-place-the-tests)
9. [Decisions waiting for the owner](#decisions-waiting-for-the-owner)
10. [After the report: the round of 10 December](#after-the-report-the-round-of-10-december)
11. [After the report: the owner's answers to questions 28, 27 and 29](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december)
12. [After the report: building the rest of the owner's answers](#after-the-report-building-the-rest-of-the-owners-answers)
13. [What is still open, and what this audit does not show](#what-is-still-open-and-what-this-audit-does-not-show)

Appendix: [every entry point with its verdict](2026-12-authorization-adjudication-rows.md), in a separate file.

## How the audit was done

### The question

The audit asked one question about every way into the server: can someone reach this who should not? A second question followed from it: is there a test that would notice if they could?

A "way in", or entry point, is anything a client can call from outside. There are three kinds. An HTTP route is a web address the app calls, such as `POST /api/auth/register`. A Socket.IO event is a named message sent over the app's live connection, such as `assign-role`. The native WebSocket at `/ws` is a second live connection with its own messages.

### Where the list of entry points came from

The starting list was the November matrix (`docs/audits/2026-11-authorization-matrix.md`). A script builds it from the router source. It lists 355 HTTP route declarations and 98 Socket.IO events. For each one it records which guard words appear in the handler. A guard is the code that checks who the caller is and what they may do. The matrix says of itself that it does not prove a guard is correct. A November backlog item (B-13 in `docs/audits/2026-11-hardening-backlog.md`) asked for a human to judge the 85 HTTP and 27 Socket.IO rows where the script found no guard word. This audit went wider and judged every entry point. But AI agents did the judging, not a human, so B-13 as written is still open.

The same script also writes `docs/audits/authz-routes.json`, a machine-readable list of 377 production API routes, one per method and path (it leaves out the operational, helper, Anchor and test routers). The matrix lists the routes of the experimental Anchor proxy (a server that only forwards requests to the main one), the helper nodes (extra machines that help with media, files or connections) and the test routers, but it does not describe what happens behind them. The audit added that: the messages sent over the `/ws` WebSocket, how the Anchor proxy forwards requests, the helper and node endpoints, and the plugin loader (none was found in the server core; see the last section). Split into one row per method and event, that gave 528 entry points.

### The steps

The work ran from 8 December 2026, 04:36 UTC, to 9 December, 21:16 UTC. It is recorded in 212 commits on the branch.

1. **A map of the guards.** Five readers each took one layer of the server: sign-in and roles; bots and service tokens; channel, DM (direct message) and call checks; live connections; router layers and helper nodes. Their map is `docs/audits/evidence/2026-12-authz/guard-model-primer.md`. Every later reader started from it. It was written before the fixes, so the code wins where they differ.
2. **Early leads.** The map and a small pilot named 27 concrete suspected holes. Each was checked against the code: 19 were real, 2 were real but deliberate, and 6 were not real.
3. **The 60 units.** The entry points were split into 60 groups of related handlers (46 HTTP groups, 14 Socket.IO groups). One reader per group traced each handler from the router to the data it touches. Each entry point got one verdict, with file and line. The table below gives the totals.
4. **Whole-server sweeps.** Fourteen more readers each hunted one kind of mistake across the whole server, not one group of handlers. Examples: what bots and guests can reach, whether the HTTP and live-connection versions of an action check the same things, and leaks in broadcast messages. They gave 100 findings. 27 were classed as vulnerabilities; 20 of those were new.
5. **The first fixes.** 40 tasks, each one commit: 39 fixes plus the fence test described next. Each fix began with a regression test, a test that reproduces the hole. It had to fail on the old code and pass after the fix. 35 of the 39 fixes are recorded as fixed and 4 as partly fixed (the rest waits for the owner or a later task). The fixes for the early leads started straight after step 2 and ran alongside steps 3 and 4. So the sweeps read code that already had those fixes in it.
6. **The fence test.** `core/crates/wabi-server/tests/authz_default_deny_contract.rs` sends a request with no credential to every route in `docs/audits/authz-routes.json`. Each must refuse, unless the file names it on a list with a reason. A new route that answers a caller with no credential, and is not on a list, makes the test fail. A separate check (`scripts/tests/test_authz_routes.py`) fails if the route list is out of date. Routes behind a setting that is off in tests (experimental replication, the field pilot) are only checked to be absent; since build round 8b2 the switched-off field pilot routes must instead answer 401 to a caller with no credential. (The field pilot is an experimental, switched-off-by-default map board where a group shares deliberate check-ins and positions.) The add-on list and one add-on's record (`GET /addons`, `/addons/{id}`) were on the waiting list until build round 8b2 built the owner's answer to question 39 (`9f574d5`); the list is now empty. The two file routes (`/blobs/{hash}`, `/blobs/{hash}/meta`) left the list when they began refusing anonymous callers (question 38, built on the branch in `bf11fda`).
7. **Independent review and repairs.** New readers looked at the fix commits without seeing the fixers' reasoning. A second reader checked the problems they reported. For 142 of 145 that check finished; the other 3 were checked on 10 December (see [After the report: the round of 10 December](#after-the-report-the-round-of-10-december)). Confirmed problems became repair tasks.
8. **Sorting the smaller notes.** 186 hardening notes and design questions were sorted against the fixed code. A hardening note is a weakness that is not a hole on its own. The sort gave: 43 owner questions, 41 duplicates, 33 backlog items, 31 already fixed, 29 missing refusal tests, 8 escalated to real holes and 1 inaccurate. A refusal test checks that the server says no.
9. **Extra hunts.** A separate AI reader named six areas the earlier passes had not covered. One example is the gap between a permission check and the moment the data is written. The hunts there gave 23 findings. All 5 classed as vulnerabilities were confirmed. The other 18 notes had no second reading until 10 December (see [After the report: the round of 10 December](#after-the-report-the-round-of-10-december)).
10. **The owner's rank rule, and the changes that applied it.** The owner set a ladder: owner, admin, moderator, member, guest. A staff power works only on a strictly lower rank (`docs/architecture/ROLES.md`). A read-only map made 136 entries for staff powers (some describe the same power from two angles); 84 broke the rank rule as written, either by reaching an equal or higher rank or by changing a server-wide setting. That stage ran 32 tasks: 19 rank changes, 12 for holes found later (11 tasks for the 13 confirmed holes that were still open, and 1 for a desktop finding no second reader had checked), and 1 to repair a failing test. 31 were fixed. 1 was blocked because this sandbox cannot build the desktop shell; a later task did it.
11. **The admins-on-admins switch.** The owner approved one switch, "Admins can act on other admins". It is off by default and only the owner can change it. It was designed, planned against the code, then built in 6 tasks: 5 fixed, 1 partly fixed. `core/crates/wabi-server/tests/staff_peer_classification_contract.rs` lists every call of the named rank helpers, so a new or moved call of one of them fails the test. Hand-written role comparisons are not caught by it; other tests cover the switch's behaviour.
12. **Missing refusal tests.** 24 tasks: 22 added tests for refusals that already worked; 1 added such tests but found one case that is not refused today (a chunk sent to someone else's resumable upload with their upload token), which is left for the owner; and 1 closed a remaining hole. A test for a refusal that already works cannot fail before a fix, because there is no fix. So the agent writing it removed the guard for a moment, saw the test fail, and put the guard back.
13. **Owner questions.** 45 questions only the owner can answer were written down, each with a recommended answer (a). A plan for building option (a) was checked against the code. The owner answered most of them on 10 December (written into the plan in `014efec`). Nothing in that plan is built yet.

Verdicts for the 528 entry points:

| Verdict | Meaning | Count |
|---|---|---|
| Sufficient | the guard ties the caller to the resource | 426 |
| Public by design | meant to answer anyone, such as the login page settings | 43 |
| Insufficient | someone could get in who should not | 25 |
| Not in a production build | tests, fixtures or developer tools | 25 |
| Uncertain | the reader could not decide | 9 |

Of the 25 insufficient rows, 24 are fixed on the branch and 1 is partly fixed; the part left waits for owner question 34. (`uncertain.json` still lists 3 of them as open, because later commits fixed them after it was written; the code at the head of the branch is what counts. It also marks the Lore unlock row as fixed, although its own note says the lock-holder part is still open; that is the partly fixed row.) These are counts of entry points. Some confirmed holes are not tied to one entry point, and several of them are still open or only partly fixed; see the sections on what was wrong and what was fixed. Of the 9 uncertain rows, 3 were later judged sufficient and 6 wait for an owner decision.

### What "confirmed" means here

A finding counts only when it names the attacker, the request and what they gain. "Looks unguarded" is not enough. "Confirmed" means a second reader, separate from the one who reported it, read the code and tried to prove it wrong. That reader could not. Both readers were AI agents. A finding whose second reading never finished is marked "unverified". That means not checked, not wrong. In `findings.json`, 56 of the 259 findings have the status "confirmed" (the 23 + 20 + 8 + 5 above) and 18 "unverified". Those 18 had a second reading on 10 December. The file was not updated; the results are in [After the report: the round of 10 December](#after-the-report-the-round-of-10-december). The rest were sorted as duplicates, owner questions, backlog notes, already fixed, missing tests or inaccurate. The 19 real early leads are recorded separately in `leads.json`.

### How a fix was proven

A fix counts as proven when its regression test failed on the old code and passes on the new code. The fix records keep the exact failure message. Across all fix, repair and test tasks, 364 items are marked fixed. For 28 of them, the record says no failure was seen first. 22 of these come from building the switch: 14 tests that pin behaviour that must not change (or add a source check, update a table or check syntax), 5 documentation changes, 1 startup log message, and 2 parts of a test that never failed on their own. 5 are repairs; one of them is a browser test that could not run here. The last is a first-pass fix whose second half was not seen failing on its own. After each stage the whole wabi-server test suite ran once. The new tests also ran three times in a row to catch tests that pass or fail by chance. Four such repeat checks were run during the audit, and a fifth after the round of 10 December. One found that a test added earlier in the audit (in `f5266af`) failed by chance. The cause was in the shared test connection helper, which was changed in `5b92f54`.

### Reviews and repairs, in total

There were four independent reviews: of the first fixes, of the rank-rule changes, of the switch and of the missing refusal tests. Together they reported 145 problems. The second reader confirmed 129, judged 13 not a problem, and did not finish 3 (a second reading on 10 December judged all 3 already fixed). Of the confirmed problems, 3 were high severity, 35 medium and 91 low. One example: a fix took two locks in the wrong order, which could make the server hang when a voice room was relinked. It was repaired in `32b75fc`. The problems led to 74 repair tasks: 68 fixed, 4 partly fixed and 2 that changed nothing because they needed an owner decision. The round of 10 December had its own review: 18 problems, 16 confirmed, 12 repair tasks (see [After the report: the round of 10 December](#after-the-report-the-round-of-10-december)).

### The evidence files

All were in `docs/audits/evidence/2026-12-authz/results/`. Since January 2027 only the four that script tests read are still [there](evidence/2026-12-authz/results/README.md); the others are in the branch [`docs-archive`](https://github.com/AzureFoxStudios/wabi/tree/docs-archive/docs/audits/evidence/2026-12-authz/results), in the same folder:

| File | What it holds |
|---|---|
| `rows.json` | one row per entry point (528) with its guard, verdict, file and line |
| `rows-open.json`, `uncertain.json` | the 25 insufficient and 9 uncertain rows, and how each was settled |
| `examined.json` | what each of the 14 sweeps and 6 extra hunts looked at |
| `leads.json` | the 27 early leads and their verdicts |
| `findings.json` | all 259 findings, with kind and status |
| `notes.json` | the 186 smaller notes that were sorted |
| `fix-results.json` | what every fix, repair, repeat check and full test run reported, with its commit |
| `review.json` | the 145 review problems, their second readings, and the 74 repair tasks |
| `rank-map.json`, `round5-plan.json` | the 136 staff powers checked against the rank rule, and the plan to apply it |
| `peer-power-design.json`, `peer-switch-plan.json` | the design and the build plan of the admins-on-admins switch |
| `round6-tests.json` | the missing-refusal-tests tasks, their repeat check and the last full test run |
| `owner-questions.json`, `owner-answers-plan.json` | the 45 open owner questions and the checked, unapproved plan for answer (a) |

Next to `results/`, the folder `docs/audits/evidence/2026-12-authz/` also holds `units.json` (the 60 units and the entry points in each), `leads/` (the notes of the 11 lead-check groups) and `pilot/` (the pilot unit read before the bulk of the work, which helped name the early leads). Two sets of side observations are kept but were not sorted one by one: `leads.json` has an `extra` key with 46 side notes from the lead-check groups, and each unit in `rows.json` has `other_observations` (314 in all). The evidence does not record what happened to each of them. Some reappear in this report (for example a game deleted for every player when one is removed); others do not.

### Limits of the method

- **Where the fixes are.** "Fixed" in this report means fixed on the audit's working branch. Since 22 December 2026 the branch up to `f07d419` is in `main` and live. Newer work is on the branch only. Sentences further down that say "not merged and not deployed" were true when they were written.
- **AI-run.** AI agents did the reading, the fixing and the reviewing. The second readers were AI agents too. No human security reviewer has checked any of it.
- **Sandbox tests.** All tests ran in a sandbox, not on a real server. The last full run (after the round of 10 December) had 1443 passed and 13 failed. Twelve fail only in this sandbox, for known reasons: nine need a real frontend build, one needs IPv6 and two need a non-root user (`.agents/skills/wabi-run-tests/SKILL.md`). The thirteenth, a test added on 10 December, failed by chance inside the test's connection helper; the helper was at fault, not the server, and it was fixed (`36435a1`, `1ca43db`). The next full run, at `7fe6412`, had 1446 passed and 12 failed, all 12 on the sandbox-only list. The run after your answers to questions 28, 27 and 29 were built, at `99d2eb1`, had 1458 passed and 12 failed, all 12 on that list. In the run before, a different test timed out once; the connect-time bug suggested as its cause was confirmed by a second AI reader and fixed on 10 December (see [After the report: the round of 10 December](#after-the-report-the-round-of-10-december)).
- **No screens.** Nobody has looked at any screen in a real browser or on a real device. That includes the new admin controls and a real two-device call.
- **The fence has a narrow reach.** It checks only the 377 production API routes, and only with no credential. It does not try a signed-in account that should be refused, and it does not cover Socket.IO events or `/ws`.
- **Not every note is settled.** 18 notes from the extra hunts and 3 review problems had no second reading until 10 December. Then 11 of the notes were found real, and 10 of those are still open (see [After the report: the round of 10 December](#after-the-report-the-round-of-10-december)).
- **One second reader, not two.** The plan first asked for two independent checks of every finding, with a third reader to break a tie. It was changed to one second reader plus a regression test that must fail first. So each finding had one second reading at most.
- **No final review of the whole branch.** The plan's last step, an independent review of the whole branch diff, has not been done. `docs/PROJECT_STATUS.md` has an entry for this audit that says which part is live and which is on the branch only.
- **Not covered at all:** rate limiting, denial of service, dependency advisories and browser-side issues, except where one directly bypasses a permission check; the frontend, where a check that exists only in the client was treated as absent; testing on physical devices or a live server; and independent checking of the encryption. New-room encryption remains experimental. It is not independently verified and not operator-blind. This audit asked who may call what; it did not review the cryptography.

## The verdict for every way in

The audit read 528 entry points in 60 small batches (called units). For each one, an AI agent traced the request from the door to the stored data. It then wrote down which check (the "guard") stops the wrong person, and gave a verdict. Of the 528, 428 are HTTP routes, 98 are Socket.IO events and 2 are WebSocket roots: the `/ws` door that opens the native live connection, and an old one in a file that is no longer compiled.

Every verdict here was given by AI agents. Suspected holes were checked again by a second, independent AI reader. No human security reviewer has checked any of it. All fixes are on the audit branch. They are not merged and not deployed.

The full list of all 528 entry points, with the verdict and guard for each, is in the [appendix](2026-12-authorization-adjudication-rows.md), generated from `docs/audits/evidence/2026-12-authz/results/rows.json`.

### What each verdict means

| Verdict | Meaning |
| --- | --- |
| SUFFICIENT | The check in front of it ties the caller to the thing they touch. Only people who should reach it can reach it. |
| INSUFFICIENT | Someone could reach it who should not, or could do more than they should. These are the holes found by reading each entry point; other holes found in other ways are in the next sections. |
| UNCERTAIN | The reader could not decide from the code alone. Either the code needed a second look, or the answer depends on what you, the owner, want. |
| PUBLIC_BY_DESIGN | It is open on purpose: to anyone, or to every signed-in account. The reader found a comment, document, test or client call that shows this is intended. |
| NOT_PRODUCTION | It never runs in a normal server. It exists only inside tests, or in a file that is not compiled. |

A verdict records what the code did when the unit was read, on 8 and 9 December 2026. Later commits changed some of these entry points. The state now is given in the tables below.

### The count per verdict

| Verdict | HTTP routes (including test and helper listeners) | Socket.IO events | WebSocket roots | Total |
| --- | --- | --- | --- | --- |
| SUFFICIENT | 345 | 80 | 1 | 426 |
| PUBLIC_BY_DESIGN | 37 | 6 | 0 | 43 |
| INSUFFICIENT | 16 | 9 | 0 | 25 |
| NOT_PRODUCTION | 24 | 0 | 1 | 25 |
| UNCERTAIN | 6 | 3 | 0 | 9 |
| Total | 428 | 98 | 2 | 528 |

These totals match the figures in the audit plan (426, 43, 25, 25 and 9, total 528).

### Verdicts by area of the app

The 60 units are grouped here into 13 areas. Each unit belongs to exactly one area.

| Area | Units | Entry points | Sufficient | Insufficient | Uncertain | Public by design | Not production |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Server administration, roles and moderation tools | 5 | 51 | 49 | 0 | 0 | 2 | 0 |
| Sign-in, accounts, profiles and privacy | 4 | 39 | 31 | 0 | 2 | 6 | 0 |
| Channels, messages, DMs and encryption over HTTP | 3 | 27 | 23 | 3 | 0 | 1 | 0 |
| Live connection: chat, groups, presence and roles | 8 | 51 | 40 | 5 | 0 | 5 | 1 |
| Voice rooms, calls and media | 8 | 65 | 55 | 3 | 3 | 4 | 0 |
| Shared workspace: whiteboards, wiki, gallery, albums, forum, notes, presentations, link previews | 8 | 75 | 61 | 6 | 2 | 0 | 6 |
| Games, emoji, places and following | 2 | 15 | 13 | 0 | 0 | 2 | 0 |
| Lore add-on | 4 | 37 | 28 | 8 | 0 | 1 | 0 |
| Projects and bots | 3 | 25 | 25 | 0 | 0 | 0 | 0 |
| Uploads and stored files | 2 | 22 | 15 | 0 | 2 | 5 | 0 |
| Payments and boosters | 3 | 26 | 24 | 0 | 0 | 2 | 0 |
| Public pages, invites and the add-on list | 1 | 12 | 4 | 0 | 0 | 8 | 0 |
| Helper machines, backups, Anchor proxy, operator tools, Tailcat and the field pilot | 9 | 83 | 58 | 0 | 0 | 7 | 18 |
| Total | 60 | 528 | 426 | 25 | 9 | 43 | 25 |

Some words in that table need a short explanation. A helper machine is a separate computer that assists the server, for example with media or file copies. The Anchor proxy is an experimental mode that forwards requests to the main server. Tailcat is an optional private-access add-on. The field pilot is an experimental map board, switched off by default, where a group shares deliberate check-ins and positions. A DM is a private chat between two people.

### The 25 insufficient entry points, and their state now

Some words used below:

- A *timeout* is a moderator's temporary block on one member in one channel. A timed-out member may still read but should not post.
- The *rules acknowledgement* is your server's rules screen. A member who has not accepted it should not post.
- A *mute* stops a member from posting in a channel.
- *Rank* is the order owner > admin > moderator > member > guest. Staff may act only on someone of a strictly lower rank. One exception: if you turn on the owner-only switch "Admins can act on other admins" (off by default), an admin may also act on another admin who is not the owner, in the places listed later in this report.
- A *DM* (direct message) is a private chat between two people. A *group* is a private chat between several people.
- *Breakout rooms* are small side rooms under a voice room.

The fixes came with regression tests. The fix commits were then read by independent AI reviewers. Most problems they confirmed were repaired; a few were left for your decision or could not be fixed without changing stored data, as noted in the rows below. "Fixed on the branch" means the change is committed on the branch, not merged and not deployed.

| Entry point | What was wrong | State now |
| --- | --- | --- |
| `DELETE /api/albums/{id}` | Staff could delete other members' albums inside a private DM or group, and a timed-out member could still delete. | Fixed on the branch by commit da74b14. Later commit cbf1b58 added the rank check. With the switch on, an admin may also do this to another admin (commit ac4e8f4). |
| `DELETE /api/albums/{id}/items/{item_id}` | Any member of the channel could delete any album item, not only their own. | Fixed on the branch by commit da74b14, refined by 604d9d9 and 8b45f73. A side effect remains: a member who added someone else's picture cannot take it out again, because the item does not record who added it. That is owner question 31. A second gap remains for the same reason: a member can attach an upload by the owner or an admin, and staff who do not outrank that uploader then cannot remove the item. They can still delete the whole album. Both wait on owner question 31. |
| `PUT /api/channels/{id}/retention` | A change to how long a DM keeps messages was announced to every connected account, which revealed who has a DM with whom. A timed-out participant could also change it. | Fixed on the branch: the announcement by 85fbf4a, bots refused by feb5593, the timeout by 0ecee62. |
| `POST /api/e2ee/channels/{channel_id}/allow-server-readable` | A bot in a new private room could choose the server-readable fallback, which only people should be able to choose. | Fixed on the branch by commit e57bfb4. |
| `POST /api/forum/{channel_id}/threads/{thread_id}/posts/{post_id}/solution` | Any participant could mark or replace the accepted answer on anyone's forum thread. | Fixed on the branch by commit bda341b. Commit 1a593b2 added that nobody may pick their own reply, and 7b8dcc0 added the rank check. |
| `POST /api/addons/lore/repos/{channel_id}/link` | A Lore user could link, and then push to, a Lore project that belongs to another channel. | Fixed on the branch by commits c590da0 and 636f95a. Commit ceb6ddc makes a refusal look the same as a missing project, so the answer no longer reveals that a name exists. |
| `PUT /api/addons/lore/repos/{channel_id}/files/{*path}` | A member who was timed out, or had not accepted the rules, could still upload files. | Fixed on the branch by commit b5639fb. |
| `DELETE /api/addons/lore/repos/{channel_id}/files/{*path}` | The same gap, for deleting files. | Fixed on the branch by commit b5639fb. |
| `POST /api/addons/lore/repos/{channel_id}/lock/{*path}` | The same gap, for locking a file. | Fixed on the branch by commit b5639fb. |
| `DELETE /api/addons/lore/repos/{channel_id}/lock/{*path}` | The same gap, for unlocking. Also, anyone with the Lore lock right can release a lock someone else holds. | Partly fixed. The timeout and rules part is fixed on the branch by b5639fb. The lock-holder part is open: the code at the head of the branch still never compares the caller with the holder. That waits on owner question 34. |
| `POST /api/addons/lore/repos/{channel_id}/branches` | A timed-out or rules-pending member could create a branch. | Fixed on the branch by commit b5639fb. |
| `POST /api/addons/lore/repos/{channel_id}/branches/{branch_name}/merge` | The same gap, for merging. | Fixed on the branch by commit b5639fb. |
| `POST /api/addons/lore/promote/from-message` | A timed-out member could post the chat notice this creates, and attachments of messages a moderator had deleted could be published again. | Fixed on the branch by commits b5639fb and c590da0. Commit 2749b23 also refuses revoked uploads, and fb05935 refuses a muted member. |
| `POST /api/messages/` | A member muted in a channel could still post there through this web route. The live connection already refused them. | Fixed on the branch by commit 1c9922a. |
| `reorder-channels` (Socket.IO) | A moderator could move voice breakout rooms in or out of their parent room. That could get around a ban on the parent room. | Fixed on the branch by commit fd32a86, with b5835b0 and d9750d0. A timing gap a reviewer found (the role check ran before the write lock was taken) was closed by commit 32b75fc. Commit 4fc4aee added a test for it. |
| `edit-message` (Socket.IO) | The server decided who wrote a message by the user name. Someone who later took a freed name could edit the earlier owner's messages. | Fixed on the branch by commit 4922788. Commit 0e7ed40 added the same mute and safety-rule checks as sending. |
| `call-recording-set-active` (Socket.IO) | When a recording person disconnected, the "recording stopped" notice could go to every connected account. | Fixed on the branch by commit 4a62ae7. |
| `delete-message` (Socket.IO) | The same user-name problem as editing. Also, moderators could delete messages written by admins or the owner. | Fixed on the branch: the user name by 4922788, the rank part by cb1475b. With the switch on, an admin may also do this to another admin (commit 8eabe92). |
| `join` (Socket.IO) | Accounts set to Invisible were shown as online to everyone. | Fixed on the branch by commits e10318d and 3c628a6. Commits ee3b249 and 29b008b closed two timing gaps with several open tabs. |
| `voice-channel-subscribe` (Socket.IO) | In a listen-only voice room, a member could find a way to speak. | Fixed on the branch by commit d762a7f. |
| `move-user-to-voice-channel` (Socket.IO) | A member moving themselves into a voice room skipped its listen-only setting and its size limit. | Fixed on the branch by commit a9e3af1, with 389018a for rank. Commit 4fc4aee closed a timing gap with a channel ban. With the switch on, an admin may also do this to another admin (commit 4cf7d85). |
| `whiteboard:cursor` (Socket.IO) | A timed-out member could keep sending cursor data to every viewer of a whiteboard, with a name label they chose. | Fixed on the branch: the label by 566bf04, the timeout and rules part by eb013de, a waiting-queue gap by 8fd4db6. |
| `assign-role` (Socket.IO) | An admin who is not the owner could demote another admin and then ban them. Bots could also be given staff roles. | Fixed on the branch: bots by d369dfa, rank by 6ee22b3. Since then, you approved the "Admins can act on other admins" switch, and it was built (for this action, in commit 4cf7d85). It is off by default. While it is on, an admin may demote another admin who is not the owner. An admin demoted this way is then a moderator or member, so any admin can ban them. |
| `POST /api/conversation-notes/{channel_id}` | A timed-out member could still write shared notes in a DM or group. | Fixed on the branch by commit c5d99dc. |
| `PUT /api/conversation-notes/{channel_id}/{note_id}` | The same gap, for changing a note. | Fixed on the branch by commit c5d99dc. |

In short: 24 of the 25 are fixed on the branch, and 1 is partly fixed. None is left untouched. Two items from these rows wait on you: who may break a Lore lock (question 34) and whether to record who added an album item (question 31).

### The 9 uncertain entry points, and how each was settled

Three are now judged sufficient: the two incident routes after a fix (commit 34b47a2), and `GET /api/lan/route` on a second reading of the code. Six needed your decision, and nothing was changed for those six during the audit. Since then you answered questions 38 and 8, and the two file routes and the helper list were changed on the branch in [build round 8b1](#build-round-8b1-10-december). The three direct-transfer events are unchanged.

| Entry point | Why it was uncertain | How it was settled |
| --- | --- | --- |
| `GET /api/blobs/{hash}` | Anyone who knows a file's fingerprint (its SHA-256 hash) can download it without signing in. Helper machines rely on this to copy files. | Built on the branch (`bf11fda`), owner question 38: anonymous callers get 401; an account credential or a paired blob-cache helper's node credential is needed. Not merged or deployed; still no per-room check. |
| `GET /api/blobs/{hash}/meta` | The same, and the answer also names the uploader, the channel and the message. | Built on the branch (`bf11fda`), owner question 38: anonymous callers get 401; an account credential or a paired blob-cache helper's node credential is needed. Not merged or deployed; still no per-room check. |
| `PUT /api/incidents/{channel_id}/{incident_id}` | It was unclear who may change an incident report. | Sufficient after commit 34b47a2: only the reporter, the person assigned, or staff who outrank the reporter may update it. The assigned person may move it along but not rewrite its text. One small gap remains: the assigned person can hand it to any account id, members or not. |
| `POST /api/incidents/{channel_id}/{incident_id}/resolve` | The same question, for closing a report. | Sufficient after commit 34b47a2. |
| `GET /api/lan/discover` | Guests and bots can see your helper machines and their home-network addresses. | Built on the branch (`c977ad1`), owner question 8: a guest or a bot gets 403; registered members still get the list. Not merged or deployed. |
| `GET /api/lan/route` | It hands out a short-lived pass for any resource without checking the caller may use that resource. | Sufficient for now, because nothing accepts the pass yet. Before any helper machine starts to trust it, this must check access. Since `c977ad1` a guest or a bot gets 403 here too (owner question 8); for registered members the pass is still not tied to the resource. |
| `p2p-offer` (Socket.IO) | Any account, guests included, can push a direct file offer to any other account, even a stranger. | You answered question 25 on 10 December (a per-person setting; not built). Unchanged at the head of the branch. |
| `p2p-answer` (Socket.IO) | The server does not tie an answer to an earlier offer between the same two people. | Waits for you. It is filed with question 25, but that question asks only about offers. |
| `p2p-ice-candidate` (Socket.IO) | The same as the answer: connection details are not tied to an earlier offer. | Waits for you, together with the answer above. |

### Entry points that answer on purpose

43 entry points were judged open on purpose. "Open" does not always mean "open to the whole internet". Twenty-one of them need a signed-in account (a guest login counts): the seven web routes and six live-connection events below, and eight that were changed to need sign-in. One of the seven, `GET /api/server-center/role-holders`, also refuses guests.

| Reason | Count | Entry points |
| --- | --- | --- |
| Health checks: they say whether the server is running (on failure `/readyz` also returns a short error reason) | 7 | `GET /health`, `/livez` and `/readyz` on the main server; `/health` on the Anchor proxy and on a helper machine; `/healthz` on the encrypted inbox; `/livez` on the development copy server |
| Sign-up doors, controlled by your admission settings | 2 | `POST /api/auth/register`, `POST /api/auth/guest` |
| The request carries its own one-time credential | 3 | `POST /api/auth/recover` (recovery code), `POST /api/nodes/join` (pairing code for a helper machine), `GET /api/steam/link/callback` (one-time Steam ticket). Since build round 8b2 (`2edcfc5`) it answers a caller without a live ticket the same whether Steam is on or off, so it no longer tells a stranger whether Steam is switched on (your answer 39) |
| Information the app needs before sign-in, with no secrets | 8 | `/api/public/build-info`, `/api/public/launch-page`, `/api/public/frontend-app-metadata`, `/api/public/backend-endpoints`, `/api/public/auth-policy`, `/api/setup/status`, `/api/media/runtime`, `/api/push/vapid-public-key` |
| Uploaded files reached by an unguessable link | 2 | `GET` and `HEAD /uploads/{filename}`. The link itself works like a key: whoever has it can fetch the file. |
| Open to every signed-in account | 7 | `GET /api/users`, `GET /api/user/profile/{id}`, `GET /api/privacy`, `GET /api/translator-config`, `GET /api/media/turn-credentials`, `GET /api/server-center/reception`, `GET /api/server-center/role-holders` |
| Live-connection events that only touch the caller's own connection or return a harmless list | 6 | `game:leave`, `retry-message`, `rejoin`, `wabidb-ping`, `get-role-definitions`, `set-role-display-name` |
| Judged public, but now need sign-in | 8 | `GET /api/payments/donations` and `GET /api/places`: commit d1cdd52 made both refuse a caller who is not signed in. `GET /api/addons` and `GET /api/addons/{id}` (`9f574d5`), `GET /api/addons/lore/health` (`16a2aed`) and `GET /api/payments/access` (`b0b93d9`): your answer to question 39. A caller with no credential, or a bad or expired one, gets 401. A guest login still reads all four. A bot key reads the add-on routes and the Lore status probe, but not the payment access policy, which takes only an account sign-in sent as `Bearer`. The Lore status probe also takes a Lore connect token that is still good for its own repository (the agent's choice, waiting for your confirmation). Tests: `workspace_contract.rs::addon_inventory_is_read_only_with_an_account_credential`, `lore_dependency_errors_contract.rs` and `wabi_sync_contract.rs`, `payment_access_contract.rs::payment_access_needs_an_account_credential`. `/api/field/capability` in its two forms (pilot on and pilot off; `2edcfc5`, the same answer): a caller with no credential gets 401 whether the field pilot is on or off; a signed-in caller gets 404 when it is off and `{"enabled":true}` when it is on (test: `field_pilot_contract.rs`). |

Four notes on this list:

- The add-on list was judged public by design, but the fence test (below) listed it as waiting for your decision. That is owner question 39. You answered it on 10 December: signed-in people only. It is built on the branch (`9f574d5`, not merged or deployed): a caller without a credential now gets 401. The same answer closed the Lore status probe (`16a2aed`) and the payment access policy (`b0b93d9`).
- `GET /api/media/turn-credentials` handed call-relay passwords to guests and bots too, and they last 24 hours. That is owner question 22. Since build round 8b1 (`8c51bb5`) a bot is refused on all three routes that hand one out. Guests and members still get one, and it still lasts 24 hours.
- `GET /api/media/runtime` still answers anyone. Since build round 8b1 (`8787575`) it names the LiveKit or helper machine address only to a signed-in caller that is not a bot. Callers who are not signed in, and bots, still see whether LiveKit and the call relay are set up, but not their addresses: the relay's host and port go only to a signed-in caller that is not a bot since `fa4ca3e` (answer 14a; not merged, not deployed).
- `GET /api/server-center/reception` shows the names of rooms that need a role. That is owner question 41.

### Entry points that never run in a real server

NOT_PRODUCTION means the code is never part of a normal running server. All 25 are of this kind. Three examples:

- Fake servers inside tests. The Anchor proxy tests start a tiny fake main server with routes such as `GET /stream` and `POST /upload`. They exist only while a test runs.
- Test helpers for link previews. Routes such as `/redirect` and `/loop` check that the server does not follow a link to a private address.
- Files that are not compiled. The old mesh routes in `core/crates/wabi-server/src/api/mesh.rs` are not part of the build. One of them, `POST /heartbeat`, has no check at all. If anyone added that file back to the build, it would become an open door. The live heartbeat is a different route, `/api/nodes/{id}/heartbeat`.

### The fence test

The fence is a test that stops a new route from slipping in without a decision. It lives in `core/crates/wabi-server/tests/authz_default_deny_contract.rs`, and the test is called `every_api_route_refuses_an_anonymous_caller_unless_listed`.

It works like this:

1. It reads the list of all HTTP routes from `docs/audits/authz-routes.json`. A script builds that list from the code.
2. It starts the real API router and sends one request to each route, with no sign-in at all.
3. Each route must refuse with 401 or 403. A route that answers anything else must be named in one of three lists in the test, with a reason.
4. A route that only exists in some builds must answer "not found" (or "method not allowed") when it is switched off. Since build round 8b2 the field pilot's routes are the exception: switched off, they must answer 401 to a caller with no credential, so a stranger cannot tell whether the pilot is on.
5. A list entry that no longer names a real route makes the test fail too.

The three allow-lists are: 10 routes that are public on purpose (13 until build round 8b2 closed the Lore status probe, the payment access policy and the field pilot probe); 43 routes that use a different credential (such as a password, a recovery code or a helper machine's secret), or read the body before they check; and routes waiting for your decision, a list that is now empty (4 until build round 8b1 closed the two file routes, 2 until build round 8b2 closed the two add-on routes). A fourth list names the 4 mount conditions (an optional build feature or a server setting) under which some routes exist only in some builds.

Numbers at the head of the branch:

- `authz-routes.json` has 377 entries (376 different method-and-path pairs; one route appears twice, once for each setting of the field pilot).
- With the Lore add-on built in, as in the full test run, the test probes 364 routes. It checks that the other 12 answer "not found" because they are switched off, and skips 1 duplicate.
- In a build without add-ons, it probes 327 routes and checks 49 for "not found".
- The test itself only demands more than 300 entries and more than 250 probes.

In the last full test run on the branch, this test passed.

It checks only the "no sign-in at all" case. It does not try a signed-in account that should be refused. The original plan asked for that second check too; it was not built.

The list of routes waiting for your decision, as it stood when this report was written. All four have since left the test's list (see their rows), so the list is empty. The test prints its list on every run, and it says plainly that being on this list is not an approval:

| Method | Route | What a caller who is not signed in gets | Who relies on it being open |
| --- | --- | --- | --- |
| GET | `/addons` | the list of add-ons: ids, names, versions, on/off flags, settings names and screen additions of every enabled add-on | No caller without sign-in was found. Closed by owner question 39 (built on the branch in `9f574d5`): anonymous callers now get 401, and the web app renews a stale sign-in before asking. |
| GET | `/addons/{id}` | one add-on's description, or "not found" naming the id | No caller without sign-in was found. Closed together with `/addons` in `9f574d5`. |
| GET | `/blobs/{hash}` | the bytes of any stored file whose fingerprint the caller knows | Closed by owner question 38 (built on the branch in `bf11fda`): anonymous callers now get 401, and helper machines send their node credential (`x-wabi-node-id`, `x-wabi-node-secret`). |
| GET | `/blobs/{hash}/meta` | the file's details: original name, type, size, upload time, uploader's account id, channel id, message id, which machines store it | Closed by owner question 38 (built on the branch in `bf11fda`): anonymous callers now get 401, and helper machines send their node credential (`x-wabi-node-id`, `x-wabi-node-secret`). |

(The paths in the test leave out the `/api` prefix.)

### The November review list (backlog item B-13)

The November audit made an automatic list of every route and event: `docs/audits/2026-11-authorization-matrix.md`. It marked a row REVIEW when it found no check in the handler's code by keyword search. Backlog item B-13 asked for a human to judge every REVIEW row. The backlog names 85 HTTP and 27 Socket.IO rows.

What happened:

- On the matrix as it stood just before this branch, a script counts 84 HTTP rows and 29 Socket.IO rows marked REVIEW in the guard column. Two more Socket.IO rows (`rejoin` and `wabidb-ping`) carry REVIEW only in the "outer wrapper" column. Both of those also have a verdict: public by design.
- All 84 HTTP rows and all 29 Socket.IO rows now have a verdict in `rows.json`. The HTTP rows were matched by source file and handler name, the Socket.IO rows by event name.
- For those 29 Socket.IO rows, the verdicts are: 22 sufficient, 3 uncertain, 2 public by design and 2 insufficient.
- The matrix file changed on this branch in four commits (b6df4a0, 3783de3, d1cdd52 and 3a5e9b8). The file says it is produced by a script and must not be edited by hand, and commits b6df4a0, d1cdd52 and 3a5e9b8 say they regenerated it. None of these commits wrote the verdicts into it. At the head of the branch it still shows 82 HTTP rows and 29 Socket.IO rows marked REVIEW in the guard column, because the script still searches for keywords and does not read the verdicts.
- B-13 says it is done when the regenerated matrix has no REVIEW rows. That is not met. The backlog entry now says "Partly done, not met". No issue has been opened for it in an issue tracker.
- The judging was done by AI agents, with independent AI second readers. B-13 asked for a human. No human has judged these rows.

## What was wrong and what was fixed: the first pass

The first pass had three parts.

- **Early leads.** 27 suspected holes were named before any wider reading started. Each was checked by a second reader. 19 turned out real, 2 real but deliberate, and 6 not real.
- **The 60 units.** The 528 entry points in the route and event lists were read, in 60 groups of handlers ("units"). Six areas these passes had not covered, among them the desktop app and the recovery link between nodes, were hunted later. 426 were judged to have a sufficient check, 43 are public on purpose, 25 had an insufficient check, 25 are not part of a production build, and 9 were uncertain at first. The units reported 136 findings. A second reader confirmed 23 of them as holes; 9 of those repeated 8 of the early leads.
- **Whole-server sweeps.** 14 readers each hunted one kind of mistake across the whole server, without seeing the units' results. Examples are bot reach, guest reach, broadcast leaks and access that survives a ban. They reported 100 findings, 27 of them holes. 20 holes were new, and a second reader confirmed all 20.

The fixes in this pass were 40 commits. Each came with a regression test. Then independent readers reviewed those 40 commits without seeing the fixers' reasoning. They reported 56 problems. A second reader confirmed 54. 26 repair tasks followed: 22 fixed their problems, 2 fixed them in part, and 2 changed nothing because they needed an owner decision.

Everything below is on a branch. It is not merged and not deployed. The audit, the second readings and the reviews were all done by AI agents. No human security reviewer has checked this work. Tests ran in a sandbox, where 12 tests fail for known sandbox-only reasons. Nobody has looked at any changed screen in a real browser or on a real device.

### The most serious holes, and what they had in common

Every hole in this pass was rated "medium" or "low", or was not rated at all. The medium ones let a person do something real to someone else. A non-owner admin could reset another admin's password and then sign in as them. A person who took over an old username could edit or delete the earlier owner's messages. A member could speak in a voice room set to listen-only. A Lore user could clone the project of a channel they were not in. A guest could publish any file in the server's public uploads. Most of these holes share one pattern: a check existed, but it checked the wrong thing. It asked "may this person read here?" when the action was a write, so a timeout or mute did not stop it. Or it matched a name instead of an account, sent an update to everyone instead of to the room, or never compared the two people's rank.

### How to read the tables

The tables below have 66 rows; some rows group several findings about the same hole. 65 are from the first pass. One, the "keep channels" row, was found while planning on 11 December and is fixed. Of the 65, 58 are fixed (10 of them only in a later round, and 4 more finished in a later round), 4 are partly fixed (one of them, LiveKit, only since 22 December and on the branch only) and 3 are open with no fix.

- **Severity** is the `final_severity` recorded in `findings.json`, the rating after the second reading. The finder's first rating (`severity`) differs for 9 rows. Some early leads have no entry of their own there; for those, the severity comes from the lead check in `leads.json`. "Not rated" means neither file records one.
- **Fix** is the short commit hash. "Later" means the hole was found in this pass but fixed in a later round on the branch; another section covers that round.
- **Tests** are listed under each table, one line per hole. Test names are `file::test name`. Test files are in `core/crates/wabi-server/tests/` unless another path is given.
- Eight smaller problems from the units and sweeps were confirmed only later, when the notes were sorted. They appear in the tables with "later" fixes.
- **State** is one of: fixed on the branch, partly fixed (with what is left), or open (with why).
- Words used below: a **channel ban** removes them from one channel. **Step-up** means an admin must type their own password again for a sensitive action. **LiveKit** is an optional separate media server for voice and video. The **live connection** is the always-open link the app uses for chat and calls, as opposed to ordinary web requests.

### Accounts and sign-in

| Hole | What someone could do | Severity | Fix | State now |
|---|---|---|---|---|
| Admins acting on other admins (L03, sio-wiring-handlers-1#1) | A non-owner admin could reset another admin's password and sign in as them, sign them out everywhere, or strip their admin role and then ban them. | medium | `1c2e1fe`; later `6ee22b3` | Fixed on the branch. The first fix missed the role change the web admin screen actually uses; the review caught it, and the later rank-rule round closed it. This holds while the owner's "Admins can act on other admins" switch is off, which is the default. With it on, an admin may demote another admin to Moderator or Member, and afterwards the usual admin powers over a member apply to them; see the section on the rank rule and the switch. |
| Old owner's recovery codes (L02) | After ownership passed to someone else, the previous owner could still use a recovery code (a one-time code for regaining ownership) to take the server back. | medium | `7bb4d7e`; repair `cbe7498` | Fixed on the branch. The lead was first judged deliberate; the owner chose to change it. The first fix missed codes of earlier owners, and the repair cancels those too. |
| Admin password reset without step-up | Anyone holding a stolen admin sign-in could reset an ordinary member's password, sign in as that member and read their DMs. | not rated | `44249b4`; client repairs `dc4669f`, `c7a4122`, `76a0cea`, `470bc67` | Fixed on the branch. The owner asked for this change. The admin reset screen was changed to match and has not been tried in a real browser. |
| Phone notifications outlive sign-out (push-messages#2) | Someone who once signed in as a member keeps getting that member's phone notifications (who wrote, in which room) after a ban, a password reset or "sign out everywhere". | medium | `f5bc91d`, `6c16dc3`; repair `646e7f3` | Fixed on the branch in build round 8c2, following your answer to question 12: every push skips a banned, switched-off or missing account and deletes each device whose session was signed out (see [build round 8c2](#build-round-8c2-11-december)). The push records are the `web_push.json` sidecar file, not a WabiDB record; two optional fields were added. Not tried on a real phone. |

Tests for the rows above:

- L03, sio-wiring-handlers-1#1: `admin_role_contract.rs::non_owner_admin_cannot_reset_revoke_or_remove_a_peer_admin`; `admin_role_contract.rs::a_non_owner_admin_cannot_change_a_peer_admins_role_or_make_an_admin`
- L02: `account_recovery_contract.rs::a_voluntary_transfer_spends_the_previous_owner_codes_and_keeps_the_new_owner_codes`; `account_recovery_contract.rs::a_transfer_spends_codes_left_by_earlier_owners_too`
- Admin password reset without step-up: `admin_role_contract.rs::admin_password_reset_requires_the_callers_own_step_up`
- push-messages#2: `push_revocation_contract.rs::real_server_ban_stops_push`, `::staff_reset_stops_push`, `::sign_everyone_out_stops_push_for_all`, `::sending_to_a_signed_out_account_attempts_no_delivery`

### Rooms and channels

| Hole | What someone could do | Severity | Fix | State now |
|---|---|---|---|---|
| Reused username (L10; sio-messages#1, sio-groups#1) | A person who took over a username someone had given up could edit or delete that earlier person's messages. | medium | `4922788`; client repair `1f6be17` | Fixed on the branch. The review found the web app's "edit my last message" shortcut also matched by name; the repair fixed it, with a test in `frontend/src/lib/components/chat/composerEditLast.test.ts`. |
| Mute skipped by the web send route (push-messages#1) | A member muted in a channel could still post by sending through an ordinary web request instead of the live connection. | medium | `1c9922a` | Fixed on the branch. |
| Edits skipped mute and safety rules (rest-socket-parity#1) | A muted member could still edit messages, and edits skipped the server's safety rules (the automatic filters a send goes through). | medium | `0e7ed40`; repair `ae1ccab` | Fixed on the branch. The review found an admin's edit of someone else's message still skipped the rules, and the web app kept a refused edit on screen. Both were repaired; the screen part was not tried in a real browser. |
| Mute skipped by threads, reactions and forum posts (policy-bypass#2) | A muted member could still change the channel's chat through new threads, reactions, forum posts and Lore announcements. | low | later `64ad66a`, `fb05935` | Partly fixed on the branch. Chat, threads, reactions, forum posts and Lore announcements are closed. Whether a mute should also stop uploads, whiteboards, wiki pages, gallery items and votes is prepared owner question 13. |
| Guest reactions (L09) | Guests could add emoji reactions; the check meant to stop them could never run. | low | `237e73a` | Fixed on the branch. The owner chose to block guest reactions. |
| Forum accepted answer (forum-incidents#1) | Any participant could mark or replace the accepted answer on anyone's forum thread. | low | `bda341b`; repair `1a593b2` | Fixed on the branch. The repair stops a moderator from choosing their own reply. |
| Incident reports (L28) | Any member could rewrite or close someone else's incident report. | medium | `34b47a2` | Fixed on the branch. |
| Moderators rewriting higher ranks' posts (role-ladder#7) | A moderator could rewrite the text of the owner's or an admin's forum posts, gallery works and incident reports, which still showed the original author's name. | medium | later `7b8dcc0`, `cbf1b58` | Fixed on the branch, in the later rank-rule round. |
| Hidden channel details sent to all (broadcast-leaks#1) | The name, description and settings of role-restricted (hidden) channels were sent to every connected user. | medium | `7275e13` | Fixed on the branch. |
| Removal did not reach games or breakout rooms (L22; sio-game#1) | A person removed from a channel kept getting its live game updates. A ban in a voice room did not reach its breakout rooms. | low | `7fd5a10`; repair `32b75fc`; later `fc8fed3` | Fixed on the branch. The first fix left the person's voice-room entry in place; a later round removed it. The review found the new breakout step could loop forever on a circular room setup, and the repair fixed that. |
| Timed-out members playing games (sio-game#2) | A timed-out member could still create and play channel games. | low | later `659a456` | Fixed on the branch, in a later round. |
| Presentation owner after removal (workspace-present-conversion-notes#2) | The owner of a presentation could still read new audience questions after being removed or banned from its channel. | low | later `89240d9` | Fixed on the branch, in a later round. |

Tests for the rows above:

- L10; sio-messages#1, sio-groups#1: `realtime_security_contract.rs::a_reused_username_cannot_edit_or_delete_the_earlier_authors_message`
- push-messages#1: `message_delivery_contract.rs::http_send_refuses_a_channel_muted_member_without_writing`
- rest-socket-parity#1: `message_delivery_contract.rs::edit_holds_to_the_send_paths_mute_and_safety_rules`; `message_delivery_contract.rs::an_admin_edit_of_another_members_message_meets_the_safety_rules`
- policy-bypass#2: `message_delivery_contract.rs::a_channel_muted_member_cannot_create_threads_or_react`; `lore_capability_enforcement_contract.rs::a_muted_member_cannot_promote_into_the_muted_channel`
- L09: `realtime_security_contract.rs::signed_guest_reaction_is_refused_and_not_stored`
- forum-incidents#1: `resource_ownership_contract.rs::only_thread_author_or_moderator_can_choose_a_solution`; `resource_ownership_contract.rs::moderator_cannot_choose_their_own_reply_as_solution`
- L28: `resource_ownership_contract.rs::another_member_cannot_rewrite_or_resolve_someone_elses_incident`
- role-ladder#7: `resource_ownership_contract.rs::forum_staff_reach_only_posts_by_lower_rank`; `resource_ownership_contract.rs::gallery_staff_reach_only_works_and_feedback_by_lower_rank`; `resource_ownership_contract.rs::incident_staff_edits_reach_only_reports_by_lower_rank`
- broadcast-leaks#1: `realtime_security_contract.rs::role_gated_channel_metadata_reaches_only_accounts_that_can_access_the_room`
- L22; sio-game#1: `realtime_security_contract.rs::channel_eviction_removes_the_evicted_socket_from_the_channel_game_room`; `realtime_security_contract.rs::channel_ban_in_voice_parent_evicts_existing_breakout_child_receivers`; `realtime_security_contract.rs::channel_eviction_terminates_on_cyclic_voice_parents`
- sio-game#2: `realtime_security_contract.rs::timed_out_member_cannot_create_claim_move_or_pass_in_the_channel_game`
- workspace-present-conversion-notes#2: `workspace_contract.rs::presentation_owner_removed_from_channel_cannot_read_new_questions`

### DMs and groups

| Hole | What someone could do | Severity | Fix | State now |
|---|---|---|---|---|
| Admin rank inside a DM (dm-privacy#1) | A DM or group member who is an admin could rewrite other members' server-readable messages and rename the room. | medium | `0e7ed40` | Fixed on the branch. |
| DM retention change told everyone (channels#1) | Changing how long a DM keeps messages was announced to every connected user, which showed who has a DM with whom. | low | `85fbf4a` | Fixed on the branch. |
| Banned members still got DMs (revocation-lifecycle#1) | A person banned from a DM or group kept receiving its new messages and kept being rung for its group calls. | low | `bca6844`; repair `2dfe9f9` | Fixed on the branch. The review found a banned member stayed in a group call already running and still got phone notifications; the repair fixed both. |
| Kicked group member kept game updates (revocation-lifecycle#3) | A person kicked from a group kept getting the group's live game updates. | low | `1f286d2`; repair `2dfe9f9` | Fixed on the branch. The review found game updates were never sent at all (a coding slip older than the audit), so the test could not prove delivery; the repair fixed both. |
| Shared notes during a timeout (workspace-present-conversion-notes#1) | A member timed out in a DM or group could still write its shared notes. | low | `c5d99dc` | Fixed on the branch. |
| Telling whether a DM exists (channels#2) | An outsider could tell whether two people have a DM from the error the server gave. | low | later `0ecee62` | Fixed on the branch, in a later round. |
| Retention change during a timeout (channels#3) | A member timed out in a DM or group could still change how long it keeps messages. | low | later `0ecee62` | Fixed on the branch, in a later round. |
| Deleting a DM during a timeout (sio-dm-moderation-badges#1) | A member timed out in a DM could still delete the whole DM for both people. | low | later `0ecee62` | Fixed on the branch, in a later round. |

Tests for the rows above:

- dm-privacy#1: `realtime_security_contract.rs::staff_rank_cannot_rewrite_or_rename_a_server_readable_conversation`
- channels#1: `channel_access_contract.rs::dm_retention_change_reaches_only_the_participants`
- revocation-lifecycle#1: `message_delivery_contract.rs::a_channel_banned_dm_participant_receives_no_new_dm_messages`; `message_delivery_contract.rs::a_channel_banned_group_member_is_not_rung_for_a_group_call`; `message_delivery_contract.rs::a_member_channel_banned_during_a_group_call_is_removed_from_it`; `message_delivery_contract.rs::a_channel_banned_group_member_gets_no_channel_message_push`
- revocation-lifecycle#3: `realtime_security_contract.rs::group_kick_removes_the_removed_socket_from_the_group_game_room`
- workspace-present-conversion-notes#1: `resource_ownership_contract.rs::timed_out_member_cannot_write_conversation_notes_but_can_read`
- channels#2: `channel_access_contract.rs::outsiders_cannot_tell_an_existing_dm_from_a_missing_one`
- channels#3: `channel_access_contract.rs::timed_out_member_cannot_change_conversation_retention`
- sio-dm-moderation-badges#1: `channel_access_contract.rs::timed_out_dm_participant_cannot_delete_the_dm`

### Calls and voice

| Hole | What someone could do | Severity | Fix | State now |
|---|---|---|---|---|
| Call set-up before the callee accepts (L11) | While a direct call was still ringing, the caller's app could already exchange connection data with the callee's device. | medium | `fc67fb2`; repair `f5266af` | Fixed on the branch. The owner asked for this change. The review found a race between answering and cancelling, and the repair closed it. A real two-device call has not been tried. |
| Moving yourself past room rules (L12; sio-voice-moderation-breakout#1) | A member could move themselves into a voice room and skip its listen-only rule and its user limit. | medium | `a9e3af1`; repair `4fc4aee` | Fixed on the branch. The repair closed a race with a ban landing at the same moment. |
| Listen-only skipped through "subscribe" (sio-voice-channels#1) | Entering a listen-only voice room through its second entry path let a member speak anyway. | medium | `d762a7f` | Fixed on the branch. |
| Timeout did not stop speaking (sio-voice-channels#3) | A member timed out in a channel could still speak in its voice room. | low | `5c64e09`; repairs `a80a294`, `4f378e9` | Fixed on the branch. The owner asked for this change. The review found a timed-out speaker on LiveKit kept speaking, and a member stayed a listener after the timeout ended; the repairs fixed both. |
| Voice mute, deafen and kick ignored rank (sio-voice-channels#2, sio-voice-moderation-breakout#2) | An admin could mute, deafen or kick the owner or another admin in voice. A moderator could do the same to an admin. | low | `951988d`; later `9a238d8` | Fixed on the branch. The owner asked for this change. The review found that lifting a mute or deafen had no rank check; that part waited for the rank rule and was fixed in that later round. An admin acting on another admin is refused while the owner's "Admins can act on other admins" switch is off (the default). With it on, admins may mute, deafen, kick and move each other in community voice, by the owner's choice. Nobody can do this to the owner. |
| Moving higher ranks out of voice (role-ladder#1) | A moderator could throw the owner, an admin or another moderator out of a voice room by moving them elsewhere. | medium | `389018a` | Fixed on the branch. |
| Restricted voice room members shown to all (L04, roster part) | The list of people in a role-restricted voice room was sent to everyone. | low | `c43482b` | Fixed on the branch. The owner asked for this change. |
| Recording notice sent to all (L01; sio-media-reactions-signaling-2#1) | When someone recording a direct call disconnected, the "recording stopped" notice went to every connected user. | low | `4a62ae7` | Fixed on the branch. |
| Re-linking breakout rooms by reordering (sio-channel-ops#1) | A moderator could detach or attach breakout voice rooms by reordering channels, getting around the parent room's bans and membership. | low | `fd32a86`; repairs `32b75fc`, `b5835b0` | Fixed on the branch. The review found this fix could make the server hang when an admin re-linked a voice room (the one problem in that review rated "high"). The repair fixed that, and a client repair fixed dragging breakout rooms. |
| Deleting with "keep channels" cut breakout rooms loose (found while planning; `planning-leads.json` delete-gated-voice-room-opens-breakouts) | An admin or the owner deleting a folder with "keep channels" moved the breakout rooms inside its voice rooms to the top level, and deleting a voice room itself while keeping its rooms did the same (that needed a hand-made request). A person the voice room's ban, membership or lock kept out could then open the breakout and read its earlier messages. The earlier audit record called this path clean. | low | `5e76cb2`, `0ace7db` | Fixed on the branch. "Keep channels" now moves only the deleted room's direct rooms, so a breakout stays under its voice room; deleting a voice room while keeping a voice room directly inside it is refused with 400 before anything is written. Since `7bb5efd` the deleting admin's own web app shows the same. A question on whether to refuse, or to delete breakouts with their voice room, is with you; the refusal is built as recommended. |
| Moving a voice room kept people who lost access (revocation-lifecycle#2) | Moving a voice room under another voice room changed who may be in it, but people who lost access stayed in. | low | `d9750d0` | Fixed on the branch. |
| Old voice entry still counted after a ban (revocation-lifecycle#4) | After a channel ban, the person's leftover place in the voice room still counted as consent for screen sharing and recording. | medium | later `fc8fed3` | Fixed on the branch, in a later round. |
| Any name on LiveKit (identity-fields#4) | A voice participant on LiveKit could appear under any name they chose. | low | later `911c408` | Fixed on the branch, in a later round. |
| Screen share and group calls skip timeout and listen-only (rest-socket-parity#8) | A timed-out or listen-only member can still send screen share, and can still send in peer-to-peer group calls, because that set-up path skips the rules the other paths apply. | medium | none | Open. A second reader confirmed it. No fix was made. It needs no decision from you. It is an engineering fix, filed in backlog item B-22. |
| LiveKit keeps people who lost access (revocation-lifecycle#7) | On LiveKit, a person who is banned, kicked, gated out or signed out stays in the voice room and can keep listening and speaking until they leave on their own. (A timeout now stops them speaking on LiveKit; see the timeout row above.) | low | Media Node: `4d6fb16`, `812d2b3`, repaired up to `d6d768c`; server: `671d038` to `9b6d644` | Partly fixed, on the branch only, since 22 December. A second reader confirmed the hole. A server ban, a sign-out that reaches the server, a voice kick and a channel ban now ask the Media Node to end that person's call. LiveKit support is experimental and off by default, and nothing was tried against a real LiveKit server. Not covered: a role change that hides a room, a timeout for listening, a deleted voice room, and signing out in the web or desktop app, which does not tell the server yet. The live version does not send these requests. Filed in backlog item B-22. |

Tests for the rows above:

- L11: `channel_access_contract.rs::direct_call_signalling_reaches_the_callee_only_after_accept`; `channel_access_contract.rs::racing_answer_and_cancel_never_leave_a_signalling_link`
- L12; sio-voice-moderation-breakout#1: `realtime_security_contract.rs::self_move_cannot_bypass_destination_listen_only_policy`; `realtime_security_contract.rs::self_move_respects_destination_capacity_but_moderators_may_still_move_members`; `realtime_security_contract.rs::queued_self_move_is_refused_after_a_destination_channel_ban`
- sio-voice-channels#1: `channel_access_contract.rs::policy_listener_admitted_by_subscribe_cannot_publish_microphone_via_all_listening`
- sio-voice-channels#3: `realtime_security_contract.rs::timed_out_member_is_admitted_to_voice_only_as_a_listener`; `realtime_security_contract.rs::timeout_stops_a_member_already_speaking_and_a_self_move_lands_as_a_listener`; `helper_resource_security_contract.rs::livekit_refresh_keeps_a_timed_out_participant_unable_to_publish`
- sio-voice-channels#2, sio-voice-moderation-breakout#2: `realtime_security_contract.rs::voice_mute_deafen_and_kick_refuse_targets_of_equal_or_higher_rank`; `realtime_security_contract.rs::voice_lifts_refuse_equal_or_higher_rank_and_restrictions_placed_by_others`
- role-ladder#1: `realtime_security_contract.rs::voice_relocation_refuses_targets_of_equal_or_higher_rank`
- L04, roster part: `realtime_security_contract.rs::restricted_voice_rosters_reach_only_accounts_that_can_access_the_room`
- L01; sio-media-reactions-signaling-2#1: `realtime_security_contract.rs::recorder_disconnect_tells_only_the_call_audience_and_own_devices`
- sio-channel-ops#1: `realtime_security_contract.rs::moderator_reorder_cannot_change_voice_parent_links_but_still_organizes_categories`; `realtime_security_contract.rs::admin_voice_relink_reorder_never_holds_a_credential_reader_while_waiting_for_the_membership_writer`
- delete-gated-voice-room-opens-breakouts (found while planning): `channel_access_contract.rs::keeping_a_deleted_folders_rooms_leaves_breakouts_under_their_voice_room`; `channel_access_contract.rs::deleting_a_voice_room_cannot_keep_its_breakouts`
- revocation-lifecycle#2: `realtime_security_contract.rs::attaching_a_voice_room_under_a_voice_parent_evicts_receivers_who_lose_access`
- revocation-lifecycle#4: `realtime_security_contract.rs::channel_ban_drops_voice_roster_consent_for_screen_share_and_recording`
- identity-fields#4: `helper_resource_security_contract.rs::livekit_token_name_is_the_callers_username_not_the_body`
- rest-socket-parity#8: no test
- revocation-lifecycle#7: no test

### Files and uploads

| Hole | What someone could do | Severity | Fix | State now |
|---|---|---|---|---|
| Deleting other people's album items (L24; albums#1) | Any channel member could delete any item from an album. | medium | `da74b14` | Fixed on the branch. The review found a side effect: a member who adds someone else's chat picture to an album cannot take it out again. Changing that needs a stored-data change; it is prepared owner question 31. |
| Deleting albums in private rooms (L25; albums#2) | Server staff could delete other members' albums inside a DM or group they belonged to. Timed-out members could delete albums. | low | `da74b14` | Fixed on the branch. |
| Album item credited to someone else (L26; albums#4) | A member could make an album item show as uploaded by another member by giving a crafted file address. | low | `da74b14` | Fixed on the branch. |
| Guest file publishing through whiteboards (guest-reach#1) | A guest could publish any file to the server's public uploads through the whiteboard image and font routes. | medium | `ef0a9c7` | Fixed on the branch. |
| Guests drawing on members-only whiteboards (guest-reach#2) | A whiteboard limited to "members" let guests draw. | low | `ef0a9c7` | Fixed on the branch. |
| Whiteboard cursor under another name (L13) | On a shared whiteboard, a person could show their cursor under someone else's name. | low | `566bf04` | Fixed on the branch. |

Tests for the rows above:

- L24; albums#1: `resource_ownership_contract.rs::another_channel_member_cannot_delete_album_items_they_did_not_add`
- L25; albums#2: `resource_ownership_contract.rs::album_delete_needs_write_access_and_staff_cannot_moderate_private_albums`
- L26; albums#4: `gallery_feedback_contract.rs::an_item_address_from_elsewhere_cannot_borrow_a_members_name`
- guest-reach#1: `whiteboard_policy_security_contract.rs::guest_cannot_publish_whiteboard_image_or_font`
- guest-reach#2: `whiteboard_policy_security_contract.rs::custom_member_draw_role_excludes_guest_accounts`
- L13: `whiteboard_policy_security_contract.rs::whiteboard_cursor_label_is_server_attested`

### Lore and projects

Lore is an optional add-on that keeps a channel's files and their version history. It runs as a separate service.

| Hole | What someone could do | Severity | Fix | State now |
|---|---|---|---|---|
| Linking another channel's Lore project (lore-1#1) | A member allowed to commit in Lore could link, clone and push to the Lore project of a channel they are not in. | medium | `c590da0`; repairs `636f95a`, `ceb6ddc` | Fixed on the branch. The review found a differently spelled name got around the check, and the refusal itself confirmed a hidden project's name; the repairs fixed both. |
| Detached project history still reachable (execution-proxy#2) | Detaching or deleting a Lore project in Wabi leaves its history on the shared Lore server, and someone could link the old name and read it. | medium | repair `636f95a` | Partly fixed. Linking a name no channel holds now needs Lore admin rights. Someone with Lore admin rights can still link a detached project's history. Re-creating a project after it was detached is a separate path that still needs only commit rights; that is owner question 35. A lasting record of who owned a name needs a stored-data change and is left for the owner. |
| Lore writes during a timeout (lore-3#1, lore-2#1) | A member timed out in a channel, or who had not accepted its rules, could still change its Lore project and upload or delete files. | medium (lore-3#1), low (lore-2#1) | `b5639fb` | Fixed on the branch. |
| Lore promote during a timeout (lore-4#1) | A timed-out member could copy a chat file into Lore ("promote") and post an announcement. | low | `b5639fb` | Fixed on the branch. |
| Promoting a deleted message's file (lore-4#2) | Promote could republish the attachment of a message a moderator had deleted. | low | `c590da0` | Fixed on the branch. |
| Promote reading revoked uploads (nested-ids#1) | Promote could read any file in the uploads folder, including uploads that had been withdrawn. | low | `2749b23` | Fixed on the branch. |
| Signed download link after a ban (L15) | A signed Lore download link (a link that works without signing in) kept working after the person who made it was banned from the server. | low | `566bf04` | Partly fixed. A ban now stops the link. A link made before "sign out everywhere", without a ban, still works until it expires. |

Tests for the rows above:

- lore-1#1: `lore_capability_enforcement_contract.rs::linking_another_channels_repo_requires_membership_of_that_channel`; `lore_capability_enforcement_contract.rs::linking_another_channels_repo_by_an_equivalent_spelling_is_refused`
- execution-proxy#2: `lore_capability_enforcement_contract.rs::linking_a_detached_repo_of_another_channel_is_refused`
- lore-3#1, lore-2#1: `lore_capability_enforcement_contract.rs::a_member_timed_out_in_the_repo_channel_cannot_write_but_can_still_read`
- lore-4#1: `lore_capability_enforcement_contract.rs::a_member_timed_out_in_either_channel_cannot_promote`
- lore-4#2: `lore_promote_membership_contract.rs::promote_refuses_an_attachment_of_a_deleted_message`
- nested-ids#1: `lore_promote_membership_contract.rs::promote_refuses_a_revoked_upload`
- L15: `lore_credential_contract.rs::signed_download_url_dies_with_a_server_ban`

### Bots

| Hole | What someone could do | Severity | Fix | State now |
|---|---|---|---|---|
| Bots holding staff roles (L06) | A bot given the Moderator or Admin role kept that power in some checks, including Lore admin rights. | low | `d369dfa`; repair `d5b8a3c` | Fixed on the branch. The review found custom whiteboard drawing roles still trusted a bot's stored role, and the repair fixed it. |
| Bots promoting into Lore unasked (L07) | A bot could copy a chat file into Lore and post an announcement without anyone asking it to. | low | `d369dfa` | Fixed on the branch. |
| Unprompted bot posts in DMs (L08) | The owner could let a bot post unprompted inside a DM or group. | low | `d369dfa`; repair `d5b8a3c` | Fixed on the branch. The review found a permission saved before the fix still worked, and the repair fixed it. That repair broke one older test's set-up, which a later round corrected (`e56c2ed`). |
| Bot renaming itself (bot-reach#1) | A bot could rename itself so more messages count as calling it, getting around the rule that bots only answer when called. | medium | `feb5593` | Fixed on the branch. |
| Bot changing DM retention (bot-reach#2) | A bot in a DM or group could change how long messages are kept, for example from "live" (not kept) to "forever". | medium | `feb5593` | Fixed on the branch. |
| Bot choosing server-readable (e2ee#1) | A bot in a new DM or group could make the "server-readable" choice meant only for people. That choice lets messages fall back from experimental encryption to text the server can read. | low | `e57bfb4`; repair `ceb6ddc` | Fixed on the branch. The repair corrected the refusal's wording. |
| Bot storing server-readable Lore files in DMs (bot-reach#8) | A bot added to a DM or group that is waiting for encryption can still store server-readable files there through Lore, with no trigger and no audit entry. | low | none | Open. A second reader confirmed it. No fix was made. It needs no decision from you. It is an engineering fix, filed in backlog item B-22. |

Tests for the rows above:

- L06: `admin_role_contract.rs::a_bot_cannot_be_given_or_use_a_moderator_or_admin_role`; `lore_promote_membership_contract.rs::a_bot_with_a_stored_admin_role_gets_no_lore_admin`; `whiteboard_policy_security_contract.rs::custom_draw_roles_ignore_a_staff_or_member_role_stored_for_a_bot`
- L07: `lore_promote_membership_contract.rs::a_bot_cannot_promote_and_post_an_untriggered_announcement`
- L08: `project_wiki_bot_contract.rs::owner_cannot_allow_unprompted_bot_posts_in_a_dm_or_group`; `project_wiki_bot_contract.rs::stored_unprompted_exception_in_a_dm_or_group_is_not_honoured`
- bot-reach#1: `project_wiki_bot_contract.rs::bot_cannot_rename_itself_to_widen_its_trigger`
- bot-reach#2: `channel_access_contract.rs::bot_member_cannot_change_conversation_retention`
- e2ee#1: `dm_encryption_contract.rs::a_bot_member_cannot_choose_server_readable_for_a_new_room`
- bot-reach#8: no test

### Hosting, helpers and operator tools

| Hole | What someone could do | Severity | Fix | State now |
|---|---|---|---|---|
| Operator commands behind a same-machine proxy (L19) | The emergency operator commands trust any request coming from the server machine itself. Behind a web proxy on the same machine, the recommended setup, every internet request looks local, so only the operator secret protected them. | medium | `fbf0bb2`; repair `fbe5cf9` | Fixed on the branch in build round 8c3. At first partly fixed: requests that carry the usual proxy headers are now refused, and the secret is compared safely. The repair also stops the service gateway (the feature that lets members reach approved local services) from pointing at the server's own port, which was a second way to look local. A same-machine proxy that adds no such header still looked local; that was owner question 44. Fixed on the branch in build round 8c3 (`9d88280`, `88d8118`, repaired in `f962f5d`): the commands are served only on a separate door bound to 127.0.0.1 (`WABI_OPERATOR_PORT`, default 3091), and the main port answers 403 to every `/api/operator` path, so no proxy in front of the main port reaches them. |
| Tailcat counted as the local console (node-secrets#1) | A person connecting through Tailcat (the private-access add-on) counted as a local console caller on the operator commands. | medium | `d99f319` | Fixed on the branch. |
| TURN relay reaches the private network (execution-proxy#5) | The bundled TURN relay (it helps calls get through firewalls) would relay any account, guests and bots included, to private addresses on the operator's own network. | medium | `c117b1e` | Fixed on the branch in build round 8c4: the bundled coturn's template refuses private, CGNAT, link-local, loopback, multicast and Docker-internal peers and TCP relaying; `TURN_ALLOWED_PEER_IPS` can reopen chosen private addresses. Not tried against a real coturn. Coturn installed by hand needs the same lines copied in. Since `50f8b97` (build round 8c6) the relay may also reach its own address, so calls where both people need it work; only when it is alone in its container network, otherwise those calls stay refused and its log says why. |
| Local-network route ignores what a helper offers (L20) | When the app asks for a helper machine on the local network, the server picks the first one online without checking that it offers the service asked for. | low | none | Open. It was left unchanged and was not put to the owner. |

Tests for the rows above:

- L19: `checkpoint_operator_contract.rs::proxied_loopback_request_with_the_secret_is_not_an_operator`; `service_access_contract.rs::registry_refuses_the_authoritys_own_listener`, `::registry_refuses_the_operator_port`; `operator_door_contract.rs::main_router_refuses_operator_paths_even_for_a_console_caller`, `::operator_port_serves_and_main_port_refuses`
- node-secrets#1: `checkpoint_operator_contract.rs::tailcat_pipe_tagged_loopback_request_with_the_secret_is_not_an_operator`
- execution-proxy#5: `turn_configuration_contract.rs::coturn_relay_refuses_private_and_internal_peers_unless_listed` (it reads the template and runs the relay's own config renderer; it does not run coturn)
- L20: no test

### Desktop app

The desktop app was not examined in this pass. It was looked at later, in the extra hunts; those findings are in the later-rounds section.

### Other

| Hole | What someone could do | Severity | Fix | State now |
|---|---|---|---|---|
| Invisible accounts shown online (sio-presence-inline#1, broadcast-leaks#4) | An account set to Invisible was listed as online to others when it connected or switched to Invisible. | low | `e10318d`, `3c628a6`; repairs `ee3b249`, `29b008b`, `4fc4aee` | Fixed on the branch. The review found a profile save still announced the account, and two open tabs could race; the repairs fixed both. |
| Ban notice showed staff reason and name (L04, ban part) | The notice sent to everyone when someone was banned included the staff member's reason and who did it. | low | `4a62ae7`; repair `a257af7` | Fixed on the branch. The review found the unban notice still named the staff member, and the repair fixed it. Whether guests should receive the full member list was raised by the fixer for the owner, but it is not among the prepared owner questions and is unchanged. |
| Two routes answered without sign-in | Anyone without an account could read the donation summary and the place list. | not rated | `d1cdd52` | Fixed on the branch. A new "fence" test, `authz_default_deny_contract.rs::every_api_route_refuses_an_anonymous_caller_unless_listed`, found these. It also found four more routes that answer anyone: file download by fingerprint, that file's details, and the add-on list and its entries. Those wait for the owner (prepared owner question 38 covers the files, question 39 the add-on list). The two file routes have since been closed by question 38 (built on the branch in `bf11fda`), and the add-on list and its entries by question 39 (`9f574d5`). |

Tests for the rows above:

- sio-presence-inline#1, broadcast-leaks#4: `channel_access_contract.rs::invisible_account_is_absent_from_other_rosters_but_sees_itself`; `channel_access_contract.rs::invisible_first_socket_and_presence_switches_look_like_absence_join_and_leave`; `channel_access_contract.rs::invisible_account_profile_save_does_not_announce_it_online`
- L04, ban part: `realtime_security_contract.rs::ban_broadcast_names_the_account_but_not_the_staff_reason_or_actor`
- Two routes answered without sign-in: `payment_access_contract.rs::donation_summary_is_read_only_with_an_account_credential`; `workspace_contract.rs::place_registry_is_read_only_with_an_account_credential`

### Leads that were not real, or were deliberate

- L05: some record updates would create a record from a missing id, but every caller first loads the record through the checked path and answers "not found" when it is missing.
- L16: Lore sign-in can fall through to an ordinary account sign-in, but every Lore handler checks permission again itself.
- L18: the service gateway check runs on every path; it refuses guests and bots and re-checks open connections about once a second.
- L21: the readiness check's error text can only say that part of the database is damaged, while the server is already unhealthy; it gives no access.
- L23: the list of stored files is admin-only. Downloading a file by its fingerprint without signing in is a separate, open owner question (38).
- L27: the old minimum-role check on joining a channel never runs, because nothing stores that setting; the minimum role that is enforced lives in Server Center.
- L02 (deliberate at the time): the previous owner's recovery codes were meant to keep working. The owner chose to change this; see the table above.
- L14 (deliberate): any signed-in non-guest account, bots and timed-out or channel-banned members included, may upload a file of any size that is not tied to any channel, and the file is then served to anyone with its address without signing in. The code and a test treat this as supported. It was not put to the owner and is unchanged.

## What was wrong and what was fixed: later rounds

After the first fixes, two more sources turned up real holes.

- **Smaller notes.** Readers had written 186 notes that were not clear holes: hardening ideas and design questions. Each note was sorted against the fixed code. Eight of them turned out to be real holes and were escalated. A second reader confirmed all 8 (1 medium, 7 low).
- **Extra hunts.** A separate AI reader named six areas the earlier passes had not covered: backups and restore, the time between a check and the write it guards, account names, live events outside the rate limit, the desktop app's native side, and the link between recovery nodes. The hunts there produced 23 findings. Five were classed as vulnerabilities, and a second reader confirmed all 5 (1 medium, 4 low). The other 18 were hardening ideas or design questions. No second reader checked those 18 until 10 December (see [After the report: the round of 10 December](#after-the-report-the-round-of-10-december)). Three of them were fixed alongside the rest; they are marked below, and the second reading of 10 December found all three real and already fixed. The others became owner questions or backlog items, or were set aside with a reason.

The 13 confirmed holes went into 11 fix tasks, all fixed on 9 December between 05:24 and 06:58 UTC. Those tasks also fixed three smaller items: the whiteboard-cursor backlog note and two items no second reader had checked. A twelfth task took on a desktop finding about CORS (the browser rule that decides which web addresses may call a server). No second reader had checked it as a hole. The task was blocked and was fixed later that day (see the desktop section below).

Independent readers then reviewed the new fix commits without seeing the fixers' reasoning. They reported 13 problems in them, and a second reader confirmed all 13 (4 medium, 9 low). Eight repair commits followed. The tables name them next to the fix they repair.

How to read the tables:

- **How serious** is the severity the second reader gave. "Low" means a narrow or slow route to a small harm. "Medium" means a realistic route to a real harm for one community.
- **Fixed on the branch** means a commit exists and a test that failed before the fix now passes. Nothing here is merged or deployed. The tests ran in a sandbox, not on a real server, and nobody has looked at any of these screens in a real browser or on a real device.
- Server tests live in `core/crates/wabi-server/tests/` unless another path is given.

### Direct messages and group chats

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Telling whether two people have a DM (channels#2) | DM ids are built from the two user ids, so anyone can guess them. Any signed-in account, a guest included, could ask for a DM by its id. A different error for "no such DM" and "a DM you are not in" told them whether two people talk privately. The review found two more ways to ask: the live send-message event, and an admin's channel-delete and room-gate routes. | Low | `0ecee62`, repaired in `2c13d97` | `outsiders_cannot_tell_an_existing_dm_from_a_missing_one` and `admins_cannot_tell_an_existing_dm_from_a_missing_one` (`channel_access_contract.rs`); `unacknowledged_outsider_cannot_tell_an_existing_dm_from_a_missing_one_by_message` (`realtime_security_contract.rs`) | Fixed on the branch |
| Timed-out member changes how long a chat is kept (channels#3) | A member timed out in a DM or group could still change how long its messages are kept, for example from "live" (not stored) to "forever". | Low | `0ecee62` | `timed_out_member_cannot_change_conversation_retention` (`channel_access_contract.rs`) | Fixed on the branch |
| Timed-out member deletes a whole DM (sio-dm-moderation-badges#1) | A member timed out in a DM could still delete the DM and its shared notes for both people. The review found that the web client then closed the DM panel without saying the delete was refused. | Low | `0ecee62`; the client part repaired in `908932a` | `timed_out_dm_participant_cannot_delete_the_dm` (`channel_access_contract.rs`); "delete DM refusal" tests in `frontend/src/lib/dmEntry.test.ts` | Fixed on the branch. The screen change has not been seen in a browser. |

### Mutes and timeouts in chat, games and whiteboards

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Muted member keeps posting (policy-bypass#2) | A member muted in a channel could still create forum threads and posts, edit a forum post, add emoji reactions and post a Lore announcement in that channel. | Low | `64ad66a`, `fb05935` | `a_channel_muted_member_cannot_create_threads_or_react` and `a_channel_muted_member_cannot_post_forum_threads_over_rest` (`message_delivery_contract.rs`); `a_muted_member_cannot_promote_into_the_muted_channel` (`lore_capability_enforcement_contract.rs`) | Partly fixed on the branch. These paths are closed. A mute still does not stop uploads, whiteboards, wiki pages, gallery items or votes. That waits for an owner decision. |
| Timed-out member keeps playing (sio-game#2) | A member timed out in a channel, or who had not accepted the rules, could still create, claim, move and pass in that channel's board game. The review found that the web app's Go board-game panel showed a vague error for the new refusal. | Low | `659a456`; the client wording repaired in `673ce80` | `timed_out_member_cannot_create_claim_move_or_pass_in_the_channel_game` and `unacknowledged_rules_block_game_create_and_claim` (`realtime_security_contract.rs`); "participation refusals say why and do not suggest a new game" in `frontend/src/lib/game-sync/present.test.ts` | Fixed on the branch. Resigning your own game while timed out is still allowed. The audit judged that this needs no owner decision, because resigning only ends the player's own game. The owner has not been asked. |
| Timed-out member's whiteboard cursor (sio-whiteboard#1) | A member timed out in a channel, or who had not accepted the rules, could keep moving a live cursor, labelled with their own name, on that channel's whiteboard for everyone viewing it. (An earlier fix had already stopped people choosing the label.) | Low (not checked by a second reader) | `eb013de` | `timed_out_member_cursor_is_not_relayed` and `unacknowledged_rules_member_cursor_is_not_relayed` (`realtime_security_contract.rs`) | Fixed on the branch |
| Outsider slows a channel through its whiteboard (gap-socketio-outside-rate-limit#4) | Each channel has one queue that puts its writes in order. A non-member's whiteboard event joined that queue before it was refused, so any account, a guest included, could slow down sending in a channel it was not in. The fix first covered joining a board. The review found the same wait in snapshot, patch and cursor events. | Low (second-read on 10 December: real, already fixed) | `eb013de`, repaired in `8fd4db6` | `non_member_whiteboard_join_does_not_wait_on_the_channel_gate` and `non_member_whiteboard_snapshot_patch_and_cursor_do_not_wait_on_the_channel_gate` (`realtime_security_contract.rs`) | Fixed on the branch |

### Lore

"Promote" copies a chat attachment into a Lore project and announces it in chat.

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Lore announcement after a ban (gap-guard-to-commit-atomicity#2) | The ban check ran once, before Lore's slow write queue. A member banned or timed out while their promote waited in that queue still had its chat announcement posted. | Low | `fb05935` | `a_promote_in_flight_when_the_author_is_banned_posts_no_announcement` (`lore_capability_enforcement_contract.rs`) | Partly fixed on the branch. The chat announcement is now refused. A Lore upload, snapshot, file delete or merge that is already waiting still lands in the project after the ban. |

### Voice and calls

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Banned account stays on a voice room's list (revocation-lifecycle#4) | The server keeps a list of who is in each voice room. After a channel ban, or after staff raised the room's role gate (the lowest role allowed in), the removed account stayed on that list. Other people's screen-share and call set-up data (connection offers and network addresses) still went to it, and it could show a recording badge in the room. The review found that a recording badge it had shown before the ban stayed up. | Medium | `fc8fed3`, repaired in `03b2f26` | `channel_ban_drops_voice_roster_consent_for_screen_share_and_recording`, `raised_gate_drops_voice_roster_slot`, `channel_ban_withdraws_a_recording_announced_before_it` and `voice_offer_refused_to_peer_that_kept_its_slot_but_lost_access` (`realtime_security_contract.rs`) | Fixed on the branch. Not tried with a real call on real devices. |
| Voice name chosen by the caller (identity-fields#4) | LiveKit is present only in builds with that feature switched on. There, a caller could choose any display name for their voice tile, such as another member's name, and other callers would see it. | Low | `911c408` | `livekit_token_name_is_the_callers_username_not_the_body` (`helper_resource_security_contract.rs`) | Fixed on the branch |

### Presentations

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Presenter keeps reading after removal (workspace-present-conversion-notes#2) | The owner of a presentation tied to a channel skipped the channel check. After being banned from or removed from that channel, they could keep reading the questions members posted, with names. | Low | `89240d9` | `presentation_owner_removed_from_channel_cannot_read_new_questions` and `presentation_owner_banned_from_channel_cannot_read_new_questions` (`workspace_contract.rs`) | Fixed on the branch |

### Uploads

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Emoji and branding published after a ban (gap-guard-to-commit-atomicity#3) | The server checked the uploader before the file arrived and did not check again. An account banned during a slow upload could still add a server-wide custom emoji. An admin demoted during a slow upload could still change the server's branding. | Low | `c20c75e` | `ban_during_body_wait_refuses_emote_publication` and `demoted_admin_branding_upload_is_refused` (`emoji_upload_contract.rs`) | Fixed on the branch |

Also fixed on the branch, outside the 13 holes above: refused uploads that answered "server error" (500) instead of "forbidden" (403). A guest starting a resumable upload, a guest's branding upload and a non-admin's or bot's branding upload were already refused; since `5b65d09` they answer 403 before the body is read. Proving tests: `branding_upload_is_admin_only` and `guest_resumable_init_is_forbidden` (`resumable_upload_contract.rs`), `branding_upload_refuses_a_non_admin_before_reading_the_body` (`emoji_upload_contract.rs`).

### Account names

A **handle** is the short @name. Several screens show it in place of the person's name, for example when you pick people for a DM.

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Copying someone's handle at sign-up (gap-name-canonicalisation#1) | Sign-up accepted any handle without checking that it was unique or well formed. Anyone who could register could take the owner's handle and look like the owner on those screens. Mentions could also go to the wrong account. The review found two side effects of the first fix: a name clash used up the invitation, and a name typed with a trailing space at sign-up no longer signed in. Both were repaired. A narrow race was left: another sign-up taking the same name at the same moment could still use up the invitation. It was fixed on 10 December (`b197c77`, repaired in `6fa96ca`). A rename of an existing account at that moment still can. | Medium | `4ae8e4e`, repaired in `00ecb9d`; sign-up race `b197c77`, repaired in `6fa96ca` | `registration_refuses_duplicate_or_malformed_handles`, `invite_survives_registration_refused_for_a_taken_handle` and `login_accepts_the_same_padded_name_registration_trimmed` (`first_boot_onboarding.rs`); `preflight_admits_no_new_name_equal_to_another_handle_but_replays_old_duplicates` (`core/crates/wabidb/src/projections/users.rs`); `an_invitation_is_not_spent_on_a_name_taken_while_it_waited` and `guest_joins_and_bot_creation_wait_for_an_invited_registration_to_claim_its_name` (unit tests in `core/crates/wabi-server/src/api/auth.rs`) | Fixed on the branch for new accounts. Accounts that already share a handle stay as they are. |
| Hidden characters in names (gap-name-canonicalisation#2) | Sign-up, guest join and renames accepted names with line breaks, invisible characters or great length, so a new name could pass for someone else's. A rename could also take the built-in bot's name. The review found more invisible characters the first list missed, and the bot-name gap on rename. | Low | `4ae8e4e`, repaired in `00ecb9d` and `8652a99` | `register_and_guest_apply_username_rules`, `profile_rename_refuses_newlines_and_invisible_characters`, `new_names_refuse_every_invisible_format_character` and `profile_rename_refuses_the_hermes_bot_name` (`first_boot_onboarding.rs`) | Partly fixed on the branch. Invisible characters on a fixed list are refused. Since build round 8c2 (your answer to question 9; `9363348`, repaired in `8b5be45`) a new name, handle or rename that only looks like another account's is refused too (`lookalike_names_are_refused_on_register_guest_and_rename`, `case_only_rename_into_a_lookalike_is_refused`). Accounts that already clash keep their names, and the list of existing clashes for you is not built. |

### The link between recovery nodes (experimental)

Recovery nodes are extra servers used by the experimental replication and standby feature. It is not a production high-availability setup. They talk to each other over their own network link.

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Strangers jam the recovery link (gap-consensus-recovery-transport#1) | Anyone who could reach a node's recovery port could open idle connections that took every slot, with no key or account. Real peer nodes were then turned away, and publishing recovery checkpoints stopped until a restart. The review found that a steady stream of idle connections could still jam the first fix. | Low | `3835e8d`, repaired in `add4812` | `actual_handler_unauthenticated_idle_sockets_do_not_starve_enrolled_peer`, `idle_handshakes_expire_at_the_handshake_deadline` and `actual_handler_full_handshake_pool_of_idle_sockets_does_not_starve_enrolled_peer` (`core/crates/wabi-consensus/src/transport/tests.rs`) | Partly fixed on the branch. The attack is harder, not closed: a fast enough flood can still push out a real peer, and publishing can still stop until a restart if a flood hits during a publication. |
| One passing error stops the recovery link (gap-consensus-recovery-transport#2) | A short-lived error, such as the server running out of open files for a moment, shut the recovery listener down until restart. | Low (second-read on 10 December: real, already fixed) | `3835e8d` | `transient_accept_errors_are_not_fatal` (`core/crates/wabi-consensus/src/transport/tests.rs`) | Fixed on the branch |

### Two earlier repairs that are not part of these rounds

The call-signalling fix `f5266af` and the voice reordering fix `32b75fc` came from the repairs after the first independent review, on 9 December at 01:03 and 03:18 UTC. Both repair first-pass fixes, so they belong with the first pass, not with these rounds. They are listed here only so they are easy to find.

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Cancelled call keeps its connection (calls#1) | A cancel that arrived while a callee was answering could leave the two accounts linked, so call set-up data kept flowing for a call that had been cancelled. This repairs `fc67fb2`. | Low | `f5266af` | `racing_answer_and_cancel_never_leave_a_signalling_link` (`channel_access_contract.rs`); `dm_ring_accept_turns_one_ring_into_one_link` (`core/crates/wabi-server/src/socketio/call_security.rs`) | Fixed on the branch. The test timed out once when many tests ran at once. A connection bug suggested as the cause was fixed on 10 December (`da03c70`), and the test passed in the full run after it. Not tried as a real two-device call. |
| Voice room reordering could hang the server (x-locks-and-awaits#1 and #2) | Two locks were taken in opposite orders. An admin moving a voice room at the same moment as a password reset or ownership transfer could stop every later live event. If a voice room was set as its own parent, or two rooms as each other's parent, a ban in that room started a loop that never ended. The loop kept the server's live events from responding. This repairs `fd32a86` and `7fd5a10`. | High for the hang, medium for the loop | `32b75fc` | `admin_voice_relink_reorder_never_holds_a_credential_reader_while_waiting_for_the_membership_writer`, `admin_voice_parent_setting_never_holds_a_credential_reader_while_waiting_for_the_membership_writer` and `channel_eviction_terminates_on_cyclic_voice_parents` (`realtime_security_contract.rs`) | Fixed on the branch. Dragging channels that have breakouts has not been tried in a real browser. |

### The desktop-hosted server, and the fix that was blocked

The desktop app can host a Wabi server on your own computer. **CORS** is the browser rule that decides which web addresses may call a server and read its answers.

| Hole | What someone could do | How serious | Fix commit | Proving test | State now |
|---|---|---|---|---|---|
| Desktop-hosted server trusts a developer address (gap-tauri-ipc-boundary#3) | Even in release builds, the server the desktop app hosts accepted browser calls from `http://localhost:5173`, the address of a developer's local web server. Any program on the same computer that could listen on that port, including another user's on a shared machine, could serve a page that reads the server's public answers. Logins are not sent along this way, so it gains little. | Low (second-read on 10 December: real, already fixed; the fixer had confirmed it in the code) | `15f5852`, repaired in `26aba18` | `release_host_cors_excludes_the_dev_origin` and `authority_receives_build_appropriate_cors_origins` (`src-tauri/src/hosting/mod.rs`) | Fixed on the branch. Checked by unit test only, not by running a release desktop build. |

This was the one fix task that was blocked for a while.

1. It was planned with the other 11 tasks. The fixer confirmed the hole in the code, but could not build the desktop app's tests: the sandbox lacked the Linux window and web-view libraries the desktop app needs. Its instructions said to stop rather than skip the test, so it changed nothing.
2. In the last stage of work (the missing-refusal tests), about 13 hours later, a fixer installed those libraries in the sandbox. It wrote the test, saw it fail on the old behaviour and pass after the change (`15f5852`). Release builds, the ones people install, now trust only the app's own built-in addresses. Debug builds, which developers use while working, still also allow the developer address.
3. The review found two weak points, and a second reader confirmed both. The test checked only the helper function, not the code that actually starts the server. The commit message also said the test had failed on the old code, which it could not have done. The repair (`26aba18`) moved the start-up settings into one function and tests the value that is actually passed to the server. Its message corrects the earlier claim.
4. One gap is left. The project's automatic build checks (CI) run this test only as a debug build, so they never check the release value. Adding a release run is a small change that nobody has made.

### Test runs

- After the repairs above, the whole server test suite ran once in the sandbox: 1326 passed and 12 failed. All 12 are on the list of tests that fail only in this sandbox (`.agents/skills/wabi-run-tests/SKILL.md`), for example because the sandbox has no real frontend build, no IPv6 and runs as the root user.
- That run covered the server only. The tests for the link between recovery nodes and for the desktop app were run separately, by the fixers that changed them.
- One test, `racing_answer_and_cancel_never_leave_a_signalling_link`, sometimes times out when many tests run at once. A repeat-run check traced one cause to the test's own connection helper, and commit `5b92f54` changed that helper. The full suite run after the last round still saw it time out once. A later check suggested a second cause in how the server's Socket.IO library starts a connection. A second AI reader confirmed that defect on 10 December, and it is fixed on the branch (`da03c70`). Whether it caused this timeout is not proven. The test passed in the full run after that fix.

### Confirmed holes from these rounds that are not fully fixed

- **A mute does not stop every kind of posting** (policy-bypass#2). Chat, forum, reactions and Lore announcements are closed. Uploads, whiteboards, wiki pages, gallery items and votes are not. *Reason:* waiting for an owner decision (should a mute work like a timeout everywhere?).
- **Lore writes already waiting still land after a ban** (gap-guard-to-commit-atomicity#2). *Reason:* it needs a change inside the Lore add-on so the check runs again just before the write. It was judged an engineering fix, not an owner question, and nobody has done it yet.
- **An invitation can still be used up by a rename** (gap-name-canonicalisation#1). The sign-up race was fixed on 10 December (`b197c77`, `6fa96ca`): other sign-ups, guest joins and new bots now wait for an invited sign-up to take its name. A rename of an existing account at that exact moment can still use up the invitation. *Reason:* renames were left out of that fix.
- **Look-alike names** (gap-name-canonicalisation#2). New look-alike names are refused since build round 8c2 (your answer to question 9). *Still open:* accounts that already clash keep their names, and the list of existing clashes and the setting to relax the check are later tasks.
- **Accounts that already share a handle** (gap-name-canonicalisation#1). *Reason:* needs a stored-data change. The stored account record has no way to change a handle, so a fix needs a planned change to how accounts are stored.
- **Flooding the recovery link** (gap-consensus-recovery-transport#1). The attack is harder but not closed. A flood that lands during a checkpoint publication can still make it fail, and a failed publication keeps publishing off until the server restarts. Keeping it off is a deliberate safety default that was not changed. *Reason:* a full fix, such as accepting connections only from the known peer nodes, was judged engineering hardening for an experimental feature and has not been done.
- **The desktop CORS fix has never run as a release build** (gap-tauri-ipc-boundary#3). *Reason:* needs a real device. The fix is in, but only a release desktop build on a real computer shows the end result, and CI does not yet test the release value.
- **Voice, call and screen changes** (revocation-lifecycle#4, calls#1, the DM-delete and Go-panel messages). The code is fixed and tested. *Reason:* needs a real device. Nobody has tried them in a real browser or a real two-device call.

## Who can do what to whom: the rank rule and the admins-on-admins switch

This section covers staff rank: which staff member may use a power on which other account. Every change described here is on the audit's working branch. Several items below are still open; each is marked as open. Nothing is merged or deployed. The work was done and checked by AI agents. Each fix was read again by a separate AI reader that had not seen the fixer's reasoning. No human security reviewer has checked any of it. The tests ran in a sandbox, where 12 tests fail for known reasons that have nothing to do with this work (see `.agents/skills/wabi-run-tests/SKILL.md`). Nobody has opened any of the changed screens in a real browser or on a real device.

A note on words used below:

- A **staff power** is something only staff can do to another person or to their content: ban, mute, delete a message, change a role, and so on.
- To **outrank** someone is to stand strictly higher on the ladder. Equal is not enough.
- Server test files live in `core/crates/wabi-server/tests/`. In the tables, `tests/x.rs::name` means the test function `name` in that folder.

### Part 1: the rank rule

You decided the rule on 9 December 2026. Your own words were that the owner is the final authority on a server, that "a private shouldn't be able to shut the president up by an order", and otherwise "standard logic and good leadership structuring". The plan file `docs/plans/2026-12-08-authorization-adjudication.md` (section "Rank rule" and the answers that follow it) turns that into these rules. The plan numbers them differently: its rules 3, 4, 5 and 6 are rules 4, 6, 7 and 8 here, and rules 3 and 5 here spell out points from its other rules and later answers.

1. **The ladder.** Owner, then admin, then moderator, then member, then guest. A bot has no staff rank.
2. **Only downward.** A staff power used on another account, or on something that account wrote or owns, works only if you strictly outrank that account. An admin cannot act on another admin. A moderator cannot act on another moderator. The one exception is your switch "Admins can act on other admins" (Part 3).
3. **Nobody acts on the owner.** No staff power works on the owner. The owner can use every staff power on anyone, except the limits in rules 6 and 8.
4. **Lifting follows the same comparison.** Lifting a restriction (unmute, undeafen, unban, ending a timeout) is itself a staff power on the restricted person. So you need to outrank them. There is one extra rule: a voice mute or deafen that the owner placed on an admin can be lifted only by the owner. This holds with the switch on or off. "The owner" means the current owner. A mute placed by a previous owner, before ownership was transferred, counts as placed by a non-owner.
5. **A lower rank may undo a higher rank's restriction on someone below both.** For example, a moderator who hears an appeal may lift a timeout an admin placed on a member. The check compares the person lifting with the restricted person. It does not look at who placed the restriction.
6. **Making and unmaking admins.** Giving or removing a role needs two things: you outrank the person as they are now, and the new role is below your own rank. So only the owner makes an admin. Only the owner unmakes one, with one exception: while the switch is on, an admin can demote another admin to Moderator or Member. An admin listed in the server's configuration file (the setting `WABI_ADMIN_USER_IDS`, here called a "configured admin") cannot be demoted by anyone in the app, the owner included. That needs a change to the configuration.
7. **Actions that hit everyone at once.** An action that reaches every account at once, such as signing everyone out, is for the owner only when it would hit accounts of equal or higher rank.
8. **Unchanged.** What you do to yourself or your own content, ordinary member features, and reading. Server rank gives no extra power inside a DM (direct message) or a group chat.

The rule only adds refusals. It never gives anyone a power they did not already have, except through your switch.

At least three places gave staff some reach inside DMs and groups when this part was written. The second and third are now answered and built:

- Inside a DM or group, a participant who is an admin can still pin messages. You have not yet decided who may pin there (question 23 in the open owner questions).
- The owner could close a media room that belongs to a DM or group call. A media room is the server-side relay that carries a call's audio and video (question 28). Answered on 10 December and built on the branch: only people in the chat close it ([details](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december)).
- The owner could permanently revoke a file shared inside a DM or group, even one the owner is not in (question 27). Answered on 10 December and built on the branch: the owner still can, but only after a confirm that names the chat, and each removal is logged first ([details](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december)).

### Part 2: the map, and what was changed

Before changing anything, the AI agents made a read-only map of every staff power, in `docs/audits/evidence/2026-12-authz/results/rank-map.json`. Each entry says whether the power, as the code stood then, already followed your rule.

| Count | What it means |
|---|---|
| 136 | Map entries for staff powers (some describe the same power from two angles) |
| 21 | Already followed the rule |
| 19 | The rule does not apply (for example, the action has no target person) |
| 84 | Broke the rule as written: someone could reach an equal or higher rank (67 entries), or a server-wide setting could be changed (17 entries) |
| 12 | Marked as a question for you, not as a clear break |

Of the 84 that broke the rule:

- **78 were changed on the branch.** The fix reports list all 78 as fixed, each with a named test. For all but one part of one test, the record says how the test failed before the fix. The exception is the feedback-deletion part of `gallery_staff_reach_only_works_and_feedback_by_lower_rank`, which was never shown failing.
- **6 were left for you.** These are: automatic safety rules (word filters) that time out or ban an admin, which the map lists three times; making a voice room listen-only, which silences the owner too; publishing new community rules that everyone but the owner must accept before posting; and any admin deleting a whole community channel.

So 18 map entries were not changed: those 6 plus the 12 questions. When the list of owner questions was finalised, they ended up like this: 9 are in the open questions (numbers 11, 16, 17, 21 and 34); 7 were found already settled by your 9 December answers (rank rules, hosting powers) or not to need a decision; 1 (accepting changed community rules) got a cautious default instead of a question: everyone but the owner, admins included, keeps re-accepting changed rules, as today; and 1 (deleting a whole channel) was dropped, see below. Two of the changes were also narrowed before they were made (pinning, and closing media rooms; see Part 1).

Deleting a whole channel needs a closer look. When the list of owner questions was finalised, that item was dropped from your list. The reason given was that your rule 7 already settles it and it should be fixed. But it was not fixed. In the code as it stands now on the branch, `delete_channel` in `core/crates/wabi-server/src/api/channels.rs` still lets any admin delete any community channel. That includes channels you created and everything in them. It is not on any later fix list and not among the 45 open questions. What you need to do: confirm that whole-channel delete should become owner-only, as rule 7 of your rank rule suggests. It is filed in the backlog as part of B-22, but no fix is planned yet.

#### The changes

19 changes were planned and made, one at a time. A 20th, making listen-only voice rooms owner-only, was held back as a question for you (question 21).

| What changed | Commit | Test that failed before the fix |
|---|---|---|
| One shared rank check now serves the whole server. A voice mute or deafen is lifted only by a higher rank, or by the person who placed it on themselves. | `9a238d8` | `tests/realtime_security_contract.rs::voice_lifts_refuse_equal_or_higher_rank_and_restrictions_placed_by_others`; `tests/admin_role_contract.rs::staff_rank_orders_owner_admin_moderator_and_ignores_bots_and_lore_tiers` |
| Over the live connection, an admin changes the role of, or lifts a ban on, only someone it outranks. Custom emoji uploaded by an equal or higher rank are protected the same way. | `6ee22b3` | `tests/admin_role_contract.rs::a_non_owner_admin_cannot_change_a_peer_admins_role_or_make_an_admin`; `tests/realtime_security_contract.rs::unbanning_an_administrator_is_for_the_owner`; `tests/realtime_security_contract.rs::emoji_deletion_reaches_only_uploads_of_lower_rank` |
| Profile badges on the owner or another admin need the owner. | `48efe53` | `tests/admin_role_contract.rs::badges_on_the_owner_or_a_peer_admin_need_the_owner` |
| Staff delete someone else's chat message only if they outrank its author. Only the owner clears a whole channel. | `cb1475b` | `tests/channel_access_contract.rs::moderation_delete_reaches_only_authors_of_lower_rank`; `tests/channel_access_contract.rs::only_the_owner_clears_a_channel` |
| In a community channel, an admin rewrites or pins someone else's message only if it outranks the author. Pinning inside DMs and groups was left as it was (see Part 1). | `4407951` | `tests/realtime_security_contract.rs::staff_edit_reaches_only_authors_of_lower_rank`; `tests/channel_access_contract.rs::pinning_needs_strictly_higher_rank_outside_conversations` |
| Closing a voice room's breakout rooms needs to outrank everyone in them and everyone who created them. | `a6aefa5` | `tests/realtime_security_contract.rs::closing_breakouts_needs_to_outrank_every_occupant_and_creator` |
| Only the owner signs every account out or cancels a sign-in by its id. Revoking an uploaded file needs to outrank whoever uploaded it. | `0c7e219` | `tests/admin_rank_contract.rs::only_the_owner_signs_out_every_account`; `tests/admin_rank_contract.rs::only_the_owner_revokes_a_session_by_jti`; `tests/admin_rank_contract.rs::upload_revocation_reaches_only_files_of_lower_rank_outside_conversations` |
| In payments, blocking, unblocking and handling another person's requests follow rank. | `88c7fb1` | `tests/payments_projection_contract.rs::payment_blocks_on_the_owner_or_a_peer_admin_need_the_owner`; `tests/payments_projection_contract.rs::lifting_a_payment_block_needs_higher_rank_or_your_own_block`; `tests/payments_projection_contract.rs::admins_close_or_confirm_requests_only_of_lower_rank` |
| Acting on a report, deciding a case, and changing someone's listed roles or role reactions follow rank. | `7c0f13a` | `tests/server_center_rank_contract.rs::case_actions_need_strictly_higher_rank` and three more in the same file |
| A non-owner admin cannot delete a listed role while the owner or another admin holds it. | `e573b37` | `tests/server_center_rank_contract.rs::removing_a_listed_role_held_by_the_owner_or_a_peer_admin_needs_the_owner` |
| Forum posts: staff edit or delete only posts by a lower rank, and choose the solution on a higher rank's thread only if they are its author. | `7b8dcc0` | `tests/resource_ownership_contract.rs::forum_staff_reach_only_posts_by_lower_rank`; `tests/resource_ownership_contract.rs::forum_solution_on_a_higher_ranks_thread_needs_its_author` |
| Gallery works, feedback, albums, album items and incident reports follow rank. | `cbf1b58` | `tests/resource_ownership_contract.rs::gallery_staff_reach_only_works_and_feedback_by_lower_rank` and three more in the same file |
| Tailcat device keys (keys for private network access): an admin changes only its own keys or those of a lower rank. | `474c6e2` | `tests/tailcat_private_access_contract.rs::device_key_admin_actions_reach_only_keys_of_lower_rank` |
| Boosters (members' volunteer relay sessions): an admin stops only a lower rank's session. Turning boosting off over a higher rank is for the owner. | `a6e40fb` | `tests/volunteer_boosters_contract.rs::admins_stop_only_booster_sessions_of_lower_rank`; `tests/volunteer_boosters_contract.rs::turning_boosting_off_over_higher_ranks_is_for_the_owner` |
| Lore: revoking a staff member's connect token, or deleting or taking over a project a staff member created, needs to outrank them. For a member's token or project, the Lore permission alone still decides. | `fbc0cda` | `tests/lore_credential_contract.rs::connect_token_revocation_protects_equal_and_higher_staff`; `tests/lore_capability_enforcement_contract.rs::deleting_or_taking_over_a_repo_needs_to_outrank_its_creator` |
| An admin ends someone else's slide presentation only if it outranks them. | `362bc75` | `tests/workspace_contract.rs::admins_end_only_presentations_of_lower_rank` |
| Closing a media room is for the owner only. | `98ec0ab` | `tests/helper_resource_security_contract.rs::closing_a_media_room_is_for_the_owner_only` |
| Service access: only the owner changes which services the owner's and admins' built-in roles reach. | `69800e7` | `tests/service_access_contract.rs::service_roles_of_the_owner_and_peer_admins_need_the_owner` |
| An admin who reaches a channel only because it is an admin (not a member of it) cannot change wiki pages or project runs of an equal or higher rank there. | `b622f33` | `tests/resource_ownership_contract.rs::a_non_member_admin_cannot_change_wiki_pages_of_equal_or_higher_rank`; `tests/resource_ownership_contract.rs::a_non_member_admin_cannot_control_runs_of_equal_or_higher_rank` |

#### What the independent review of these changes found, and the repairs

Separate AI readers then reviewed these commits. They reported 40 problems against the rank-change work (its commits, and in a few cases older code next to them). A second reader confirmed 31, judged 8 not to be a problem, and left 1 with no recorded verdict. One more confirmed problem was found later in a repair of this work (helper-repair#1); the totals table counts it under the missing-refusal-tests review. (The same review also covered the hole fixes made in the same round; those 13 problems are in the later-rounds section.) The main repairs:

| Problem found | Repair | Commit | Test |
|---|---|---|---|
| A stored role that could not be read counted as "member", so the check could fail open (no second reading was recorded at the time, and it was repaired anyway; a second reading on 10 December found it real and already fixed). | An unreadable role now leaves the rank unknown, and the check refuses. | `c424480` | `tests/admin_role_contract.rs::staff_rank_fails_closed_when_the_stored_role_does_not_decode` |
| After that repair, the owner could no longer fix such an account. | The owner may still act on an account whose role cannot be read. | `1263881` | `tests/admin_role_contract.rs::the_owner_can_repair_an_account_whose_stored_role_does_not_decode` |
| Four older hand-written checks still let an admin act on an admin whose role could not be read. | Those four places now use the shared rank check. | `f98318a` | `tests/admin_role_contract.rs::non_owner_admin_cannot_act_on_an_admin_whose_role_does_not_decode` |
| A voice restriction on the owner with no recorded placer could not be lifted by the owner. | The owner can always lift a voice restriction on itself. | `30cb0f5` | `tests/realtime_security_contract.rs::owner_lifts_an_unattributed_voice_restriction_on_itself_and_an_admin_does_not` |
| An admin could replace a payment block the owner placed on it with its own, then lift it. | Refused. | `9c60598` | `tests/payments_projection_contract.rs::an_admin_cannot_overwrite_a_block_the_owner_placed_on_it` |
| Saving the role list could clear role reactions on a higher rank's message. A staff comment could move a case about a higher rank. | Both refused. | `0505d2e` | `tests/server_center_rank_contract.rs::role_list_changes_do_not_clear_role_reactions_on_higher_rank_messages`; `tests/server_center_rank_contract.rs::staff_comment_does_not_move_a_case_about_equal_or_higher_rank` |
| A listed-role change could slip in between the rank check and the save. | The rank is checked again while the change is being saved. | `bc95055` | `tests/server_center_rank_contract.rs::listed_roles_rank_is_read_under_the_membership_writer` |
| A non-owner admin could add itself to a custom service role and reach services you withheld from admins. Presentation ending compared rank with the creator, not with the current presenter. | Both closed. | `48e1364`, `14b0865` | `tests/service_access_contract.rs::a_non_owner_admin_cannot_widen_its_own_or_a_peers_service_role`; `tests/workspace_contract.rs::admins_end_only_presentations_of_lower_rank` |
| Lore: deleting, detaching or importing over a project skipped the rank check in some cases. | The check now always runs. | `5d23e43`, `533b8ca` | `tests/lore_capability_enforcement_contract.rs::deleting_a_repo_missing_its_binding_still_needs_to_outrank_its_creator` |
| A project run's bot could rewrite a higher rank's wiki page. | Refused. | `9de5c5e` | `tests/resource_ownership_contract.rs::a_non_member_admins_run_cannot_have_a_bot_rewrite_a_higher_ranks_page` |
| Album items: the rank was compared with the wrong person. | Partly fixed (see below). | `604d9d9`, `8b45f73` | `tests/resource_ownership_contract.rs::staff_remove_a_lower_ranks_item_from_a_higher_ranks_album`; `tests/resource_ownership_contract.rs::album_item_with_unknown_adder_is_left_to_the_album_or_server_owner` |
| Smaller repairs: media rooms, Tailcat keys, boosters, a broken forum category rename and its refusal text. | Each closed (the boosters item is a stronger test, not a code change). | `67079a9`, `967e6b4`, `eb0a4b9`, `024383c` | `tests/helper_resource_security_contract.rs::repointing_a_placed_media_room_is_for_the_owner_only` and others |
| The web app still offered buttons the server now refuses. | Message delete and forum buttons now appear only when you outrank the author. | `1ed8d4b`, `00d655a` | `frontend/src/lib/channelStore.voicePolicy.test.ts` ("staff message delete is offered only on authors of strictly lower rank"); `frontend/src/lib/forumIdentity.test.ts` ("staff manage only posts by a strictly lower rank, as the server checks") |

These are still open from this part of the work:

- **Album items are only partly fixed.** Wabi does not record who added an item to an album. Recording it would change a stored record, and stored records need a planned migration. That is your question 31.
- **Safety rules.** Any admin can write an automatic safety rule whose timeout or ban then hits other admins. Only your own messages are exempt. This is your question 16.
- **Unreadable roles elsewhere.** In other places, such as channel access, the older checks still treat an unreadable role as "no role".
- **The service-role screen** still offers checkboxes that the server refuses for non-owners.

### Part 3: the switch "Admins can act on other admins"

On 9 December 2026 you approved one switch: "Admins can act on other admins". You set these conditions. It is off by default. Only you can change it. It is for admins only. A server that wants to stay strict is not pushed out of strictness, and one that wants to loosen is not held back. With nothing configured, the server works on the strict setting.

Three designs were compared before building (`peer-power-design.json`): a "deputy" rank between owner and admin, staff powers granted per role, and owner-only on/off switches. A reduced form of the switch design was recommended: it is off by default, needs no change to stored WabiDB records, lets each community choose, and touches about eight files.

The switch was built on the branch, then reviewed and repaired. The statements below were checked against the code as it stands now on the branch, mainly `AppState::outranks_or_peer` and `AppState::admin_peer_actions_granted` in `core/crates/wabi-server/src/state.rs` and `save_policy` in `core/crates/wabi-server/src/api/admin.rs`, and against `tests/staff_peer_actions_contract.rs`.

**Nobody has looked at the switch screen in a real browser.** The evidence is the server tests and the frontend unit tests (small automatic tests of screen logic, run without a browser). Right after the switch was built, and before the repairs, the two new server test files were run three times each with the same result every time. At that point one file had 18 tests. It has 22 now, and the 4 tests added by the repairs have not been repeat-checked. After the repairs, a full server test run gave 1355 passed and 12 failed; all 12 are the known sandbox-only failures.

#### Who can flip it, and what turning it on requires

- **Reading the setting.** Any admin can read it. When nothing is saved, the answer is "off".
- **Changing it.** Only the owner can change it. Any other signed-in account gets "refused" (HTTP 403), and a request with no sign-in gets HTTP 401. Both happen before the server reads the request body (`tests/staff_peer_actions_contract.rs::non_owner_is_refused_before_body_is_parsed`).
- **Turning it on** needs a fresh password check (a step-up): you type your password again and get a short-lived proof. The proof must be your own and must be at most 120 seconds old (`owner_turning_on_needs_fresh_stepup`).
- **Turning it off** needs no password (`owner_turning_off_needs_no_stepup`). Saving "on" while it is already on also needs none.
- **What the server stores.** The server accepts only `{"adminsOnAdmins": true}` or `{"adminsOnAdmins": false}`. Anything else is refused. The server itself adds who changed it and when (`stored_value_is_built_by_the_server`).
- **On screen.** The switch sits under Admin › Roles. You turn it on with your password. Other admins see it but cannot change it. When you save it, other admins' apps are told to read it again.

#### Exactly what it allows when on

It works through one check, `outranks_or_peer`. That check first asks the normal strict question. Only if the answer is no does it look further. It then allows the action only when **all** of these are true:

- both accounts rank exactly admin;
- they are two different accounts;
- neither one is the owner;
- the switch reads "on".

Configured admins count as admins here. While the switch is on, a configured admin and an ordinary admin can act on each other in the ways listed below. The one exception is demotion: nobody can demote a configured admin in the app.

The check is used in only three kinds of place. With the switch on, an admin can do these things to a different admin who is not the owner:

1. **Demote them** to Moderator or Member (`switch_on_admin_demotes_peer_admin_attributed`). The record of the change names the admin who did it. Once demoted, that person is an ordinary moderator or member.
2. **Voice moderation, in voice channels only:**
   - mute, deafen or kick them, or move them to another voice channel or a breakout room (`switch_on_admin_mutes_deafens_kicks_and_moves_peer_admin`);
   - close breakout rooms they are in, but not while you, the owner, are in one of the rooms or created one (`switch_on_close_breakouts_with_peer_admin_inside`);
   - lift a voice mute or deafen on them, but only when the record names who placed it and that person is not you, the current owner (`switch_on_peer_lift_only_for_non_owner_placed`). A restriction with no recorded placer, or one that cannot be read, is refused.
3. **Community content, in community channels only (never in a DM or group):**
   - delete or pin their chat messages;
   - delete their forum posts, gallery works, feedback on gallery works, and albums (`switch_on_peer_content_actions`, `switch_on_admin_deletes_peer_admin_forum_gallery_feedback_album`). Deleting their album or gallery work also deletes what others added to it, your additions included;
   - end their slide presentation, but only in a community channel. The admin must be allowed to act on both the person who started it and the current presenter. So a presentation handed over to you stays yours to end.

The apps do not yet have controls for muting or deafening another person in voice, or for ending someone else's presentation. The server allows those actions with the switch on, but the screens do not offer them.

#### What stays owner-only, even with the switch on

The test `keep_strict_sites_refuse_a_peer_admin_with_switch_on` turns the switch on. It then checks that an admin trying each of these on another admin is refused and that nothing is written:

- a server ban, and lifting one (also `unban_of_admin_is_owner_only_inline`);
- the older remove-role command;
- editing their message;
- resetting their password or signing them out;
- acting on a report about them, or changing that report's status;
- their listed roles;
- revoking their uploaded file;
- placing a payment block on them, or lifting one you placed.

Other tests add more:

- making anyone an admin;
- changing your role or a configured admin's role (`switch_on_admin_still_cannot_make_admin_or_touch_owner_or_configured_admin`);
- editing their forum post or gallery work;
- removing an item they added to an album;
- lifting a voice restriction you placed.

Signing everyone out was already owner-only. Many other places, such as Lore tokens and projects, Tailcat keys, booster sessions, service roles, role reactions, wiki pages and project runs, simply never read the switch. A separate test, `tests/staff_peer_classification_contract.rs`, lists every place that calls the rank check. It fails if a new call appears that is not listed, or if a place that should stay strict starts using the switch. That test cannot see checks that were written by hand without the shared helper. The switch-on tests above cover the main ones.

#### What it never does

- It never acts on the owner. The switch's extra allowance never applies when the owner is either party. An admin's action on the owner is always refused, and the owner's own actions follow the normal strict rule (`outranks_or_peer_matrix`).
- It never makes anyone an admin.
- It never applies in a DM or group. One thing in a group did not change, and it does not come from the switch: an admin who is a participant can pin there, with the switch on or off.
- It never changes any other pair of ranks. A moderator still cannot act on a moderator, and so on (`outranks_or_peer_matrix`). The strict check itself is unchanged and never reads the switch (`outranks_is_unchanged_with_switch_on`, `the_strict_rank_primitives_never_read_the_switch`).

#### When the setting is missing or unreadable

The server reads the setting from the file on every check. It keeps no copy in memory and takes no lock. The switch reads as **off** in all of these cases: the file is missing or cannot be read, the file is not valid JSON, the key is missing, or the value is anything other than `true`. The server logs a warning when the file is unreadable or not valid JSON. Two tests cover this: `reader_reads_off_for_missing_corrupt_and_malformed_files` and `peer_sites_unchanged_when_off_missing_or_corrupt`. If you try to save while the file is corrupt, the save is refused with "service unavailable" (HTTP 503) and the file is left as it was (`corrupt_file_save_is_503_and_unchanged`). When the switch is on, the server writes a line saying so to its log at startup.

#### Where it is stored

The switch is the key `staff_peer_actions` in the file `admin_policies.json` in the server's data directory. It is an ordinary settings file. It is **not** part of WabiDB, the server's own event-based database. So no stored WabiDB record or event changed, and no data migration is needed.

One caution, from `docs/deployment/BACKUP_AND_RECOVERY.md`: restoring an older copy of this file can turn the switch back on. So can promoting an experimental standby server that received a copy of it. (The standby feature is experimental and is not high availability.) After any restore, check Admin › Roles.

#### Cautious defaults taken where you have not decided

- Admins cannot time out or channel-ban each other directly. That is your question 15. Note that question 15's wording was written before the switch was built, so it says the switch "is not built yet".
- The older remove-role command stays strict. With the switch on, demotion goes only through the normal role change.
- A voice restriction with no recorded placer, from data written before placers were recorded, can be lifted only by the owner. It might have been yours.
- Nobody without a strictly higher rank may put a new voice mute or deafen over an existing one they could not lift. Without this, an admin could take over someone else's mute and then lift it. This also refuses replacing a restriction that has already expired, which is stricter than it needs to be.
- A presentation with no channel stays under the strict rule.
- Pinning inside DMs and groups is left as it was (question 23).
- If a client is disconnected when you change the switch, it misses the notice. It picks up the change after a reload or a change of account or server. The server itself is never affected, because it reads the file on every check.

#### What the independent review of the switch caught, and the repairs

The review reported 27 problems. A second reader confirmed 22 and judged 3 not to be a problem. For 2, no second reading was recorded at the time, but both were repaired anyway; a second reading on 10 December found both already fixed. Several reports describe the same problem. The important ones:

| Problem found | Repair | Commit |
|---|---|---|
| **Serious.** With the switch on, an admin could get around "only the owner lifts the owner's mute". It would place its own mute over yours, which made it the placer, and then lift it. | Placing a mute or deafen over one the caller could not lift is refused. | `728f298` (test `switch_on_remute_cannot_launder_owner_placed_restriction`) |
| An admin you muted could clear the mute by muting itself and then lifting its own mute. This was possible even with the switch off, and existed before the switch. | Refused. | `728f298` (test `switch_on_remute_cannot_launder_owner_placed_restriction`) |
| The same trick worked on a mute another admin had placed. | Refused, switch on or off. | `175250c` (test `self_replace_cannot_launder_restriction_placed_by_another`) |
| Deleting another admin's forum posts, gallery works, feedback and albums was on your approved list but had not been built. The screen text had been reworded to match. | Built, and your approved wording restored. | `ac4e8f4` |
| The test that lists every rank-check call could be fooled by a helper hiding a switch call. It also wrongly forbade the strict callers the design needs. | The test was tightened twice. | `943a3b7`, `6adacc0` |
| No test proved that the turn-on password check must be the owner's own. | Test case added. | `943a3b7` |
| A non-owner's request was read before it was refused. | The refusal now comes first. | `e18933c`, `53a3e31` |
| Other admins' apps did not learn about a change until they reloaded. | The server now sends a signal that carries no value, and apps read the setting again. | `dbce5f5` |
| The warning said encrypted messages "stay on their devices" after an admin signs in as a demoted admin. That was untrue for messages sent afterwards. | Warning corrected (see below). | `5c7e514` |
| The Thai text was in English. A failed turn-on left the switch looking on. The help text spoke to "you" when shown to other admins. Voice-lift refusals gave the wrong reason. | Each fixed. | `5c7e514`, `ab807a4` |
| Some voice actions had no test showing they are refused when the switch is off, missing or corrupt. | Tests added. | `ca50eda` |

The plan file says the switch was built in commits `9c24158` to `4c39c03`. Most repairs above came after that, up to `53a3e31`. One, `943a3b7`, was made during the build, right after the first two switch commits were reviewed.

#### What a demoted admin is exposed to

The warning you see on screen says this, and it is worth repeating. Once an admin is demoted to Moderator or Member, the strict rule treats them like any moderator or member. Any admin can then ban them, sign them out, or reset their password and sign in as them.

Signing in as them shows their server-readable private messages, meaning messages the server can read: those in older rooms and any plaintext fallbacks. New-room encryption is experimental, not independently verified and not operator-blind. Encrypted messages sent to them before that sign-in stay on their own devices. But the sign-in adds a new device, and other people's apps accept that device without asking. So encrypted messages sent to them after the sign-in can be read too (`docs/ENCRYPTION_STATUS.md`, known gaps).

The current warning text differs from the wording you approved on 9 December. It was reworded to stay true. You may want to read and approve it again. It is shown under Admin › Roles. The English text is in `frontend/src/lib/i18n/locales/en.json`, keys `rnp.peer_warning` (what you see) and `rnp.peer_warning_admin` (what other admins see); the Spanish and Thai versions are in `es.json` and `th.json`.

### Part 4: your other decisions, and ideas recorded but not built

#### Decisions of 8 December 2026

You chose to change all seven items below. Each was fixed on the branch with a regression test:

| Decision | Commit | Test |
|---|---|---|
| In a direct call, only the ring reaches the person being called until they accept. | `fc67fb2` | `tests/channel_access_contract.rs::direct_call_signalling_reaches_the_callee_only_after_accept` |
| The previous owner's recovery codes stop working when ownership is transferred. | `7bb4d7e` | `tests/account_recovery_contract.rs::a_voluntary_transfer_spends_the_previous_owner_codes_and_keeps_the_new_owner_codes` |
| An admin resetting a member's password must re-enter its own password first. | `44249b4` | `tests/admin_role_contract.rs::admin_password_reset_requires_the_callers_own_step_up` |
| Guests cannot add reactions. | `237e73a` | `tests/realtime_security_contract.rs::signed_guest_reaction_is_refused_and_not_stored` |
| A channel timeout also stops speaking in that channel's voice room. | `5c64e09` | `tests/realtime_security_contract.rs::timed_out_member_is_admitted_to_voice_only_as_a_listener` |
| The list of who is in a role-restricted voice room goes only to accounts that can enter it. | `c43482b` | `tests/realtime_security_contract.rs::restricted_voice_rosters_reach_only_accounts_that_can_access_the_room` |
| Voice mute, deafen and kick are refused against an equal or higher rank. | `951988d` | `tests/realtime_security_contract.rs::voice_mute_deafen_and_kick_refuse_targets_of_equal_or_higher_rank` |

Two of these need a real check before any deploy: a real two-device call, and the admin password reset screen in a real browser. Neither has been done.

#### Decisions of 9 December 2026

- **The rank rule** (Part 1).
- **Equal rank.** Communities build their own structures. So acting on an equal should be a power you grant, not something fixed either way. The default stays "strictly lower only". This led to the switch.
- **Undoing.** A lower rank may lift a restriction a higher rank placed on someone below both (rule 5).
- **Hosting powers.** Issuing credentials for helper servers and similar set-up work stays with the owner and admins, so a group can share it. No change.
- **The switch.** Approved, built and reviewed (Part 3). An admin demoted through it is an ordinary member afterwards. Demoting asks for no second password.
- **Admins never edit each other's content,** switch or not. In your words, it "feels wrong, like petty fights".
- **A restriction the owner placed on an admin is lifted only by the owner.** In your words, "if an owner voice mutes an admin it's probably serious".

#### Not decided

These are still open questions: what guests may do, what bots may do in DMs and groups, what admins may see of private conversations, the Lore defaults, and the routes anyone can reach without signing in. All 46 open questions (45 from the checked list plus question 46) have a recommended answer each. You answered them on 10 December (see the plan); your later replies the same day settled questions 4, 10, 19, 24, 38, 45 and 46 as well. Some answers are built on the branch since then; see [the owner's answers to questions 28, 27 and 29](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december) and [build round 8b1](#build-round-8b1-10-december).

#### Ideas you raised that were recorded and not built

- An optional mode, off by default, in which admins can vote to replace an owner. It would be off by default because a corrupt group of admins could abuse it.
- Options for the owner to move the hosting or to stop hosting.
- A full teardown was considered and judged overreach toward the people who run anchor servers (helper servers that pass traffic through to the main server). It is not planned.
- For undoing restrictions, a server that wants more could later add approvals. That is an idea only. Today people talk it through, or place the restriction again.

## Second opinions: the independent reviews and repairs

The fix commits of each round were given to reviewers who had not seen the fixer's notes or reasoning. The reviewers read the commits, the code and the audit's plan. The evidence records the problems they reported, not a list of every commit each one read. A fixer who explains their own change tends to repeat the same blind spot, so a fresh reader is more likely to notice what the fix missed, broke or claimed without proof. A second reader then checked almost every reported problem against the code (all but three; see "The three problems first left without a second reading" below). Repair tasks acted on the problems that held up and on the three that had no second reading at the time (checked on 10 December).

All of this was done by AI agents. No human security reviewer has checked the reviews or the repairs. Every repair is fixed on the branch only: nothing here is merged or deployed. The tests ran in a sandbox where 12 tests fail for known reasons that apply only to that sandbox (listed in `.agents/skills/wabi-run-tests/SKILL.md`). Repairs to the web and terminal screens were checked with unit tests only. Nobody has looked at them in a real browser or on a real device.

### What the reviewers were asked to look for

A reviewer could report six kinds of problem. Across all reviews:

| Kind | Meaning | Reported |
|---|---|---|
| Fix incomplete | The hole is still open by another path | 60 |
| Test does not prove | The new test would pass even if the fix were removed | 23 |
| Docs or wording | A doc, message or commit text says something untrue | 21 |
| Breaks a legitimate use | The fix also blocks something people should be able to do | 19 |
| New bug | The fix itself added a new fault | 11 |
| Other | Anything else | 11 |

### The numbers, review by review

There were four reviews, one after each stage of fixing. The first covered the first fixes. The second covered the rank-rule changes, plus 12 fix tasks for holes found later (11 were done in that stage; the twelfth, a desktop CORS setting, was fixed in the last stage in `15f5852`). The third covered the admins-on-admins switch. The fourth covered the added tests for refusals that already worked. Of the second review's 53 problems, 40 concern the rank changes and 13 the hole fixes.

"Confirmed" means a second reader checked the claim against the code and agreed. "Rejected" means the second reader found it was not a problem. "Not verified" means no second-reader result exists for it. A repair task could cover several problems. Its overall outcome is "fixed", "partly fixed" (some of its problems were left open) or "changed nothing" (it stopped before changing code because an owner decision was needed).

| Review | Problems reported | Confirmed | Rejected | Not verified | Repair tasks | Fixed | Partly fixed | Changed nothing |
|---|---|---|---|---|---|---|---|---|
| First fixes | 56 | 54 | 2 | 0 | 26 | 22 | 2 | 2 |
| Rank rule, with the hole fixes made alongside | 53 | 44 | 8 | 1 | 28 | 26 | 2 | 0 |
| Admins-on-admins switch | 27 | 22 | 3 | 2 | 12 | 12 | 0 | 0 |
| Missing refusal tests | 9 | 9 | 0 | 0 | 8 | 8 | 0 | 0 |
| **Total** | **145** | **129** | **13** | **3** | **74** | **68** | **4** | **2** |

One of the second review's 28 repair tasks fixed an unstable test helper rather than a reviewed problem.

The 3 "not verified" problems had a second reading on 10 December, which judged all 3 already fixed. The table keeps the counts recorded in `review.json`, which was not updated.

These totals match the summary line of the collection script (`docs/audits/evidence/2026-12-authz/collect.py`): 145 problems, 129 confirmed, 13 not a problem, 3 unverified, 74 repair tasks done.

For each problem, the repair task also recorded its own outcome. Of the 132 problems that were confirmed or not verified:

| Outcome per problem | Count |
|---|---|
| Fixed in the repair, usually with a test that failed before | 116 |
| Already fixed on the branch by an earlier commit, or the test passed on the old code | 11 |
| Left for the owner, no change | 3 |
| Blocked, no change | 2 |

These are the labels each repair task gave. One problem counted as fixed, the operator console (operator#1), was only partly fixed; see "Repairs that were only partly done or changed nothing" below. At least five counted as fixed had in fact been fixed by an earlier commit, so the true split between the first two rows is about 111 and 16.

The second readers rated the 129 confirmed problems as 3 high, 35 medium and 91 low. Some problems were reported more than once by different reviewers, so these counts are slightly higher than the number of distinct issues. For example, the missing peer deletion of forum posts, gallery works and albums under the switch was reported five times.

A note on "fixed": these outcomes are what each repair task reported. Only a few repair commits were themselves reviewed again (see the two cases below where a repair needed its own repair). The others rest on their tests and on the full test runs.

### The problems that mattered most

#### Rated high by the reviewer or the second reader

| Reference | What it was | Repair commit | Test |
|---|---|---|---|
| A blocked admin could lift the owner's payment block (rank-payments-rank#1) | The owner blocks admin B from payments. B re-blocks itself, which overwrote "who placed this block" with B's own id. B could then lift it. | `9c60598` | `an_admin_cannot_overwrite_a_block_the_owner_placed_on_it` |
| Dragging a voice room could hang the server (x-locks-and-awaits#1) | A new fault from a fix (`fd32a86`). A lock is a gate that lets only one writer through at a time. The reorder handler held one lock and waited for a second, while a password reset or ownership transfer held the second and waited for the first. Each waits forever. This is called a lock-order hang. | `32b75fc` | `admin_voice_relink_reorder_never_holds_a_credential_reader_while_waiting_for_the_membership_writer` |
| An admin could reach services the owner had withheld (y-rank-consistency#1) | A non-owner admin could put itself into a custom role that listed a withheld service. The reviewer rated it high; the second reader rated it medium. Part of it had already been closed by `48e1364`. | `14b0865` | `a_non_owner_admin_cannot_widen_its_own_or_a_peers_service_role` |
| An admin could undo the owner's voice mute on another admin (z-switch-scope#1, also reported as peer-demote-and-voice#1) | A new fault from the switch. With the switch on, admin A could mute admin B again over the owner's mute. The new mute replaced the record of who placed it, so A could then lift it. | `728f298` | `switch_on_remute_cannot_launder_owner_placed_restriction` |

A related case was found next to the last one (z-switch-scope#2). An admin who was muted could mute itself again, which made the record name itself as the placer, and then lift its own mute. This was older than the switch. It was repaired in `175250c`, test `self_replace_cannot_launder_restriction_placed_by_another`.

#### New faults that a fix had added

Confirmed problems of the kind "new bug" (10 of the 11 reported; one was rejected), plus one case where a repair needed its own repair:

| Reference | What it was | Repair commit | Test |
|---|---|---|---|
| (x-locks-and-awaits#1) | The lock-order hang above. | `32b75fc` | see above |
| (x-locks-and-awaits#2) | Banning someone from a voice room walked through its child rooms with no limit. If two rooms were each other's parent, the walk never ended and held a server-wide lock. | `32b75fc` | `channel_eviction_terminates_on_cyclic_voice_parents` |
| (voice-reparent#2) | Any member could send a settings change that made the server take its server-wide write lock before checking the sender was an admin. Repeating it slowed every join and message. | `b5835b0` | `non_admin_voice_parent_setting_never_queues_the_membership_writer` |
| (voice-policy#2) | A member who joined voice while timed out stayed a listener after the timeout ended, until they rejoined. | `a80a294` | `a_member_who_joined_while_timed_out_speaks_again_once_the_timeout_is_lifted` |
| (presence-invisible#2) | If one browser tab went Invisible while another tab joined, the account could stay shown as online. | `ee3b249` | `a_tab_joining_while_another_goes_invisible_leaves_no_ghost_online` |
| (holes-new-account-names-are-checked#1) | The new name check ran after the invite was used up. A name clash burned a single-use invite. | `00ecb9d` | `invite_survives_registration_refused_for_a_taken_handle` |
| (rank-rank-helper-voice-lifts#1) | A mute stored in an older format has no "placed by". Nobody, not even the owner, could lift such a mute on themselves. | `30cb0f5` | `owner_lifts_an_unattributed_voice_restriction_on_itself_and_an_admin_does_not` |
| (peer-core-repair#2) | A repair of the switch's checking test made that test refuse a call shape the design requires. | `6adacc0` | `the_table_checks_catch_a_peer_call_hidden_from_classification` |
| (x-docs-and-records#5) | A refusal from Lore confirmed that a repo name was bound to a private channel. The second reader noted this was what remained of a worse leak the fix had closed, not a fresh one. | `ceb6ddc` | `linking_another_channels_repo_answers_like_a_missing_repo` |
| (rank-gallery-albums-incidents-rank#2) | A member could add someone else's upload to an album and so choose which staff could remove it. | none, left for the owner | none |
| (helper-repair#1) | A fault a repair added, not a fix: a repair (`c424480`) made an account whose stored role could not be read count as "unknown rank". That also locked out the owner, so nobody could repair the account from inside the app; only an offline data repair would work. | `1263881` | `the_owner_can_repair_an_account_whose_stored_role_does_not_decode` |

#### Fixes that blocked something people should be able to do

All 19 problems of this kind were confirmed.

| Reference | What broke | Repair commit | Test |
|---|---|---|---|
| (admin-hierarchy-stepup#2, x-docs-and-records#2) | The web password-reset dialog showed a wrong own password, or a refusal, as a connection failure. | `dc4669f` | `a refused own password is reported as such, not as a connection failure` (frontend) |
| (admin-hierarchy-stepup#3, x-frontend#1) | The terminal client's admin password reset always failed, because it sent no step-up. | `c7a4122` | `admin_reset_password_sends_own_stepup_and_never_temporary` |
| (x-frontend#3) | An idle admin's reset failed because an expired login token was sent to the step-up. | `76a0cea` | `admin reset refreshes an expired access token before stepping up` (frontend) |
| (message-authorship-edit#1, x-frontend#4) | A refused edit or delete stayed on screen as if it had worked. | `ae1ccab`, `aa26779` | `a refused edit`, `a refused delete` (frontend) |
| (x-frontend#5) | Voice kick and drag were offered against equal or higher rank, and the refusal was never shown. | `aa26779` | `voice kick and drag are offered only against a lower-ranked member` (frontend; tests the helper only, the sidebar's own check has no test) |
| (voice-reparent#1) | Dragging channels to the top level failed when breakout rooms existed. | `b5835b0` | `breakout rows keep their voice parent for reorders` (frontend) |
| (voice-policy#3) | A moderator could not move a timed-out listener, but was told the move worked. | `a80a294` | `moderator_move_of_a_timed_out_listener_moves_them_and_a_move_of_nobody_is_an_error` |
| (lore#2) | A Lore repo bound to a deleted channel could never be linked again, not even by the owner. | `636f95a` | `owner_can_relink_the_repo_of_a_deleted_channel` |
| (holes-new-account-names-are-checked#3) | A name typed with a trailing space at sign-up could no longer log in. | `00ecb9d` | `login_accepts_the_same_padded_name_registration_trimmed` |
| (rank-forum-rank#1) | Moving a thread to another forum category failed for threads by a higher rank, because the web client left out the title. | `024383c` | `forum_recategorise_with_client_payload_reaches_higher_rank_threads` |
| (rank-gallery-albums-incidents-rank#1) | Staff could not remove a lower rank's item from an album owned by a higher rank. | `604d9d9` | `staff_remove_a_lower_ranks_item_from_a_higher_ranks_album` |
| (rank-socket-message-delete-clear#1) | Staff delete mode offered every message, so refused deletes flashed away and came back. | `1ed8d4b` | `staff message delete is offered only on authors of strictly lower rank` (frontend) |
| (y-frontend#5) | A refused delete of a direct message (DM) was silent and the DM panel closed anyway. | `908932a` | `delete DM refusal` (frontend) |
| (z-setting-and-recovery#3) | Other admins' screens did not learn that the owner changed the switch until they reloaded. | `dbce5f5` | `a staff-peer-actions-updated signal re-reads the switch` (frontend) |
| (helper-repair#1) | The owner lock-out above. | `1263881` | see above |
| (albums-incidents#1) | A member who adds someone else's chat attachment to an album cannot take it out again. | none, blocked | none |

#### A notable older bug the reviews found

Game moves never reached the other players (eviction#3, x-locks-and-awaits#3). The server built the "game state" message but never actually sent it, because one missing `.await` meant the send step never ran. A fix had not caused this; it was older. But it meant the game tests could not prove what they claimed. It was repaired in `2dfe9f9`, test `group_kick_removes_the_removed_socket_from_the_group_game_room`.

### The three problems first left without a second reading

For these three, `results/review.json` holds no second-reader result. The evidence does not say why. On 10 December a second AI reader checked all three and judged each already fixed by the commits named below; `review.json` was not updated. All three came from early reviews of foundation commits in the middle of a build: the shared rank helper, and the core of the switch. In each case the repair task checked the claim against the code itself before acting. That is not the same as an independent second reading, so they stayed "not verified" until 10 December.

| Reference | What the reviewer reported | What the repair did |
|---|---|---|
| (helper#1) on commit `9a238d8`, rated low | The shared rank helper promised to fail closed when an account's stored role could not be read. Fail closed means: when in doubt, refuse. In fact an unreadable role counted as an ordinary member, so a moderator could act on an admin whose role record was damaged. The reviewer noted the old code had the same weakness, so this was not a regression. | The repair agreed and added a test that failed first: `staff_rank_fails_closed_when_the_stored_role_does_not_decode` (`c424480`). That repair then locked the owner out of such accounts. A reviewer caught this (helper-repair#1) and it was repaired in `1263881`. |
| (peer-core#1) on commit `e6ff894`, rated low | The test that lists every rank check could miss a new helper that wraps the switch, or a call written in an unusual form. So "a forgotten call fails the test" was only partly true. | The repair added checks, plus a test that runs those checks on deliberately bad examples (`943a3b7`). No existing test check failed; the repair showed the gap by reading the test. A reviewer then found two faults in that repair (peer-core-repair#1 and #2), both confirmed and repaired in `6adacc0`. |
| (peer-core#2) on commit `9c24158`, rated low | The code was correct, but no test proved that the step-up for turning the switch on must belong to the owner's own account. | The repair added that case to `owner_turning_on_needs_fresh_stepup` (`943a3b7`). It passes on the current code. The repair says it would fail if the account check were dropped; that was not shown by running it. |

### Repairs that were only partly done or changed nothing

Six repair tasks did not finish everything they were given. Two of the open items were later closed by the rank-rule round. Four remain open and wait for the owner.

| Repair | Outcome | What is left, and why |
|---|---|---|
| Admin step-up and admin hierarchy | Partly fixed (`dc4669f`, `c7a4122`) | A non-owner admin could still demote another admin through the role-change event that the web screen uses (admin-hierarchy-stepup#1). The fix would have changed an existing test, so the repair stopped for an owner decision. The owner's rank rule settled it later. With the owner's admins-on-admins switch off (the default), the latest code on the branch refuses this, in `6ee22b3`, test `a_non_owner_admin_cannot_change_a_peer_admins_role_or_make_an_admin`. With the switch on, an admin may demote another admin to moderator or member, as the owner approved. The title of commit `1c2e1fe` still claims more than that commit did. |
| Voice lifts by rank | Changed nothing | Lifting a voice mute or deafen had no rank check (voice-rank-roster#1). An existing test described the old behaviour as intended, so the repair stopped. The rank rule settled it later, in `9a238d8`, test `voice_lifts_refuse_equal_or_higher_rank_and_restrictions_placed_by_others`. |
| Albums | Changed nothing | A member who adds someone else's chat attachment to an album cannot remove it again (albums-incidents#1). The fix needs a new stored field saying who added each item. That is a change to stored data, which needs a planned migration (a careful, versioned conversion of the stored data). Open; it is owner question 31. |
| Album and incident ranks | Partly fixed (`604d9d9`) | A member can pick whose upload an album item points to, and so which staff can remove it (rank-gallery-albums-incidents-rank#2). The real fix is the same stored field as above. The other option would reverse an existing test. Open; same owner question 31. |
| Service access and rank consistency | Partly fixed (`14b0865`) | Automatic word-filter rules written by any admin can time out or ban other admins and moderators; only the owner is exempt (y-rank-consistency#2). Which rule is right is a product choice. Open; it is owner question 16. |
| Operator console | Partly fixed (`fbe5cf9`) | The emergency console trusts requests from the server machine itself. A web proxy on the same machine that adds no forwarding header looks like a local caller, so only the operator secret protects these commands (operator#1). It became owner question 44, and since build round 8c3 the commands are served only on their own door bound to 127.0.0.1, and the main port refuses them (`9d88280`, `88d8118`; not merged or deployed). The repair also reported two smaller leftovers: the checkpoint job routes sit outside the rate limiter (the part that slows down repeated attempts), so they allow unlimited guesses of the operator secret; and a proxy on a different local port in front of the server is not detected. Since build round 8c5 no route on the door has a rate limit, on purpose (`e849838`): a long random secret is what protects it, and a short or example secret is warned about. The service gateway now refuses an entry on the door's port; a proxy on another local port is still not detected. |

Repair tasks marked "fixed" also noted smaller items they left for the owner. Examples that are still open at the head of the branch: a loop of channels saved by older code stays saved (new loops are refused since `b3d892f`); a screen that is offline when the owner changes the switch misses the change until a reload; Lore repo names are still not checked when a repo is created. These are listed in `results/review.json` under each repair's notes, and the ones still open are in the last section of this report.

### What the rejected problems had in common

In 11 of the 13 rejected problems the code did what the reviewer said, but the second reader judged it intended rather than a fault: the owner's rank rule allows it (for example, staff acting on reports about themselves), the plan had accepted it as a known limit, or the same answer was already available by another route. In the other 2, the harm the reviewer predicted did not follow from the code (a slowdown that was not significant, and a hidden message that comes back on reconnect).

Two of the 11 need a closer note. Admins removing breakout rooms by deleting the channel (rank-socket-breakout-close#1) was not judged harmless. It was left unchanged because it had been parked as an owner question. Other admins' screens missing a change of the switch (z-frontend-and-words#5) was rejected by one second reader, but a different second reader confirmed the same issue (z-setting-and-recovery#3), and it was repaired in `dbce5f5`.

## How the fixes are held in place: the tests

A fix only stays fixed if something notices when it breaks. In this audit that "something" is an automated test. A test is a small program that sets up a situation, such as "a member tries to ban someone", and checks the server's answer. If a later code change reopens a hole, the test should fail and say so. This section explains which tests were added, what they prove, what they do not prove, and how the full set of tests behaved over time.

Everything described here is on the audit branch. It is not merged and not deployed. The tests ran in the sandbox, not on a real server. AI agents wrote and ran them, and other AI agents checked the work. No human security reviewer has checked any of it.

### The rule every fix followed: a test that failed first

Each fix came with a regression test. The rule was that the test must fail on the code before the fix and pass after it. A test that passes on the broken code proves nothing about the fix.

The fix records show how well this rule held. Across the fixing and building work (repairs and the last test round not counted), 195 items are recorded as fixed. For 172 of them the record describes how a test failed before the change. The other 23 fall into three groups. 14 items come from building the "Admins can act on other admins" switch. Their tests pin behaviour that must not change, add a new source check, update a table or check syntax, so they passed before and after by design. 6 items have no test at all: 5 documentation changes and 1 startup log message. In 3 items, one part of a test was never seen failing on its own, because an earlier part of the same test failed first. Two of these are in the switch work, and one is a first-pass voice fix (sio-voice-moderation-breakout#2).

### Proving a test can fail when nothing needs fixing

The last round added tests for refusals that already worked. Here the server was already right, so there was no broken code to test against. The method was different. The agent switched off the one check in the server code, for example by replacing the condition with `if false`. It ran the new test and watched it fail. Then it put the check back.

The git history supports the claim that the server code stayed unchanged in this round's test commits. The round had 24 tasks. 23 of them produced a commit that changes exactly one test file and nothing else (checked with `git show --stat` on each). The 24th task fixed a real hole: a server hosted by the desktop app, built for release, let web pages at the developer address `localhost:5173` read its answers (the CORS rule). That commit (15f5852) changes the desktop shell code, `src-tauri/src/hosting/mod.rs`. Its message said its test "failed on the old string". A later repair commit (26aba18) corrected this: against the old code that test would not even have compiled, and putting the old setting back would not have made it fail. The repair added `authority_receives_build_appropriate_cors_origins`, which reads the setting off the real launch command. Its record says it failed with the old setting restored, in a release-style build. Its release half runs only in such a build, not in an ordinary test run.

The later repairs to this round were mostly test-only too, with three exceptions in non-test code:

- 26aba18 moved the desktop shell's launch settings into a function, so a test can read the allowed origins off the real launch command (described above).
- c0d9bfe makes a guest's profile, picture or background upload return "forbidden" instead of a server error.
- 63ceb53 adds a helper method to `api/steam.rs` that only tests use. It ships in the production program but cannot be reached over the network.

The switch-off proofs themselves were never committed. They were done in a working copy and then undone. The evidence for each is the agent's own report of the failure it saw, in `docs/audits/evidence/2026-12-authz/results/round6-tests.json`. The round records 52 items as done. For the 51 test-only items, each record names the check that was switched off and the failure that followed. The 52nd is the desktop fix above.

### The fence test: no credential, no entry

`core/crates/wabi-server/tests/authz_default_deny_contract.rs` holds one test, `every_api_route_refuses_an_anonymous_caller_unless_listed`. It reads the route list in `docs/audits/authz-routes.json`, which has 377 entries. A route is one web address plus a method, such as `GET /places`. For each route that is switched on in the test build, the test sends a request with no login at all. The answer must be 401 or 403, which mean "not signed in" and "not allowed". Routes that exist only with an optional setting the tests never turn on (10 field-pilot routes and 3 replication routes) are not checked for a refusal: 12 are only checked to be switched off, and 1 duplicate is skipped. Since build round 8b2 a switched-off field-pilot route must answer 401 to a caller with no credential; a switched-off replication route must still be absent.

A route that answers anything else must be listed in the test file, with a reason. There are three allow-lists, plus a fourth list of mount conditions:

| List | Entries | What it means |
|---|---|---|
| Public on purpose | 10 | Pages needed before sign-in, such as the login policy and build info. It had 13 until build round 8b2 removed the Lore status probe, the payment access policy and the field pilot probe (your answer 39). |
| Other credential, or body read first | 43 | Routes that use a password, node secret, upload token or similar, or that read the request body before checking the caller. For most of these the test also sends a well-formed body and checks the refusal. |
| Open, waiting for the owner | 0 | Empty since build round 8b2. `GET /blobs/{hash}` and `GET /blobs/{hash}/meta` left this list when they began refusing anonymous callers (question 38, built on the branch in `bf11fda`), and `GET /addons` and `GET /addons/{id}` when they did (question 39, `9f574d5`). |
| Mount conditions | 4 | Four mount conditions (an optional build feature or a server setting). Together they cover 51 routes. When a condition is off, the test checks that its routes are absent; when it is on, they are probed like any other route. |

When it was first added (3783de3), the test failed on purpose on six open routes. A later fix (d1cdd52) made two of them require sign-in: the donation summary and the place list. The other four went into the "waiting for the owner" list. The test also fails if a list entry no longer names a real route, so the lists cannot quietly go stale.

What the fence test does **not** prove matters as much. It only proves that a route refuses a caller with no credential. It says nothing about a signed-in member reaching something meant for admins. It says nothing about one member reaching another member's private room. It does not cover Socket.IO events or WebSocket messages, only web routes. The route list covers the main API router only. Routes served elsewhere (the app shell router, checkpoint jobs, the WebSocket endpoint, and the separate helper, inbox and replica programs) are not in it. Those wrong-user cases are covered, where they are covered, by the separate tests named in each fix.

### The rank tests and the switch tests

The server owner decided a rank rule: owner, then admin, then moderator, then member, then guest. Staff can act only on someone of strictly lower rank. The owner also approved a switch, "Admins can act on other admins". Two test files are dedicated to the switch and to finding every rank check. The rank rule itself is also tested by behaviour tests in many other files, for example `admin_rank_contract.rs` and `server_center_rank_contract.rs`.

`core/crates/wabi-server/tests/staff_peer_classification_contract.rs` has 7 tests. They read the server's source code as text; they do not run the server. Its main test, `every_rank_helper_call_is_classified`, finds every call of a rank helper (a small function that compares two people's ranks). Each call must appear in a table of 101 rows: 51 strict, 27 calls inside the 17 functions approved for the switch (8 of those calls are themselves strict rank checks kept beside the switch-aware one), 14 helpers built on other helpers, and 9 helper definitions. A new rank check that is not in the table fails the test, so a forgotten place stays visible. Other tests in the file check that only the approved places can read the switch, and that the strict rank check never reads it. One test, `the_table_checks_catch_a_peer_call_hidden_from_classification`, proves the checker itself catches a hidden call. The file says plainly what it cannot see: rank comparisons written by hand, without the helpers.

`core/crates/wabi-server/tests/staff_peer_actions_contract.rs` has 22 tests. These do run the server. They check that only the owner can change the switch, and that turning it on needs a fresh password check. A missing or damaged setting must read as "off". With the switch on, an admin can act on another admin only in the approved places. Some actions stay strict even then, for example `keep_strict_sites_refuse_a_peer_admin_with_switch_on`. Behaviour must be unchanged when the switch is off, missing or damaged (`peer_sites_unchanged_when_off_missing_or_corrupt`).

### The round that added tests for refusals that already worked

Earlier reading had found refusals that worked but had no test. Without a test, a future change could remove them unnoticed. This round had 24 tasks: 23 to add tests, and one that fixed the desktop shell hole described above. 23 tasks finished; one finished in part.

Between commit 26fa13b, the last commit before the round, and the current branch head, 58 test functions were added under `core/crates/wabi-server/tests` and `src-tauri` (56 marked `#[tokio::test]` and 2 marked `#[test]`). Two files gained no new test function; there an existing test was extended instead.

Three cases were not written, because an existing test already covered them:

| Case | Existing test | How it was confirmed |
|---|---|---|
| A peer admin cannot ban another admin, even with the switch on | `keep_strict_sites_refuse_a_peer_admin_with_switch_on` | By reading only; no switch-off proof was run. |
| Only the owner clears a room's history | `only_the_owner_clears_a_channel` | By reading only; not run. |
| Someone with no role on a slide deck cannot read its questions when it is presented outside a room | `presentation_owner_removed_from_channel_cannot_read_new_questions` | Switched the check off; the existing test failed. |

One case is left open. The resumable upload chunk route, `PUT /upload/resumable/chunk`, accepts the per-upload token alone. It does not check which account sends the data. So if account B somehow held A's upload id and token, B could add data to A's unfinished upload. B cannot get that token through the normal start or finish steps. Whether the chunk route must also check the account is a decision for the owner, so no test was written. (Later settled as question 46: the route keeps the token as its only credential, and build round 8b2 added `a_chunk_with_a_wrong_upload_token_is_refused_and_stages_nothing`, `caa61e9`.) The other parts of that task were done: an outsider cannot start an upload into a private room (`outsider_cannot_start_an_upload_into_a_private_conversation`), another account cannot resume or finish my upload (`another_account_cannot_continue_or_complete_my_upload_session`), and only admins upload branding (`branding_upload_is_admin_only`).

### Repeat-run checks

A flaky test passes or fails by chance, usually because of timing. To catch these, the new tests were run three times in a row, and results were compared. This was done four times during the audit, once more after the round of 10 December, once after the fix of the connection helper, and again after each round that built your answers (the last row; the round for questions 28, 27 and 29 gives its own figures in its section):

| After | Test files run | Runs each | Result |
|---|---|---|---|
| The first review and repairs | 21 groups | 3 | No test changed result. Five fixed waits of 50 to 150 milliseconds, in tests the audit added, were noted as timing risks. |
| The rank-rule work | 18 | 3 | One older test changed result (see below). One new check allows only 1 second for a reply, noted as a risk. |
| The switch | 2 | 3 | No test changed result. |
| The missing-refusal tests | 21 | 3 | No test changed result. No new fixed waits. |
| The round of 10 December | not recorded | not recorded | No test changed result, and none failed every time. Three timing risks were noted; the record does not name them. |
| The fix of the connection helper (`36435a1`, `1ca43db`) | 8, plus `channel_access_contract` | 3 (15 for `channel_access_contract`, under load) | No test changed result. The 8 files passed every time. `channel_access_contract` had 75 passed and 1 failed every time; the failure is on the sandbox-only list (it needs a non-root user). |
| Build round 8b1, after its repairs | 12 server test targets (the server's unit tests and 11 test files), and the frontend unit suite | 3 | No test changed result. The unit tests had 631 passed and 4 failed every time; the 4 are on the sandbox-only list. The 11 test files passed every time. `channel_access_contract` was not among them; its new failure showed in the full run (see [build round 8b1](#build-round-8b1-10-december)). |
| Build round 8b2, after its repairs | 17 server test files, the server's unit tests (whole, and filtered to Lore), and the Lore add-on's unit tests | 3 | No test changed result. Failures every time: the 4 sandbox-only unit tests, the root-only `channel_access_contract` test, and `every_rank_helper_call_is_classified` (see [build round 8b2](#build-round-8b2-11-december)). The desktop shell's tests could not be built for this check. |
| Build round 8c1, after its repairs | 7 server test files and the server's unit tests | 3 | No test changed result. Failures every time: the 4 sandbox-only unit tests and the root-only `channel_access_contract` test. The frontend unit suite ran once (see [build round 8c1](#build-round-8c1-11-december)). |
| Build round 8c2, after its repairs | the whole `wabi-server` package (every test file and the unit tests), `wabidb` and `wabi-tui`; the frontend unit suite | 3 (frontend 2) | One test changed result: `wabi_sync_contract::health_probe_answers` failed in 1 of the 3 full runs, with "Text file busy" while the test started a stand-in Lore program it had just written, and passed in the other 2 and in 5 of 5 runs alone. It looks like a race inside the test process, not the round's change; that is not proven. Otherwise the failures every time were the 12 on the sandbox-only list. `wabidb`, `wabi-tui` and the frontend gave the same result each time (see [build round 8c2](#build-round-8c2-11-december)). |
| Build round 8c3, after its repairs | 20 server test files, the server's unit tests and the `wabi-instance-snapshot` tests, in one run each time; the frontend unit suite | 3 (frontend 1) | No test changed result: 965 passed and 5 failed every time, with identical per-test results. The 5 are the 4 sandbox-only unit tests and `recovery_peer_operator_contract::allocated_cleanup_failure_closes_admission_and_restart_refuses_remnants`, which needs a non-root user and so fails here as root (on the sandbox-only list). `wabi_sync_contract::health_probe_answers` passed every time; the "Text file busy" race behind its round-8c2 failure was found and removed in this round (see [build round 8c3](#build-round-8c3-11-december)). The desktop shell and `scripts/host-safety` were not repeated. |
| Build round 8c4, after its repairs | 6 server test files (`turn_configuration_contract`, `tailcat_private_access_contract`, `tailcat_owner_filter_contract`, `tailcat_ban_cutoff_contract`, `staff_peer_classification_contract`, `authz_default_deny_contract`), the private-access add-on's unit tests, and `scripts/tests` | 3 | No test changed result, and none failed: `scripts/tests` had 114 tests OK each time, the add-on's 8 unit tests passed each time. The frontend ran once (see [build round 8c4](#build-round-8c4-11-and-12-december)). |
| Build round 8c5, after its repairs | 7 server test files (`operator_door_contract`, `checkpoint_operator_contract`, `authz_default_deny_contract`, `operator_door_timeout_contract`, `turn_configuration_contract`, `media_helper_address_contract`, `recovery_peer_operator_contract`), the server's unit tests, and `scripts/tests` | 3 | No test changed result. Failures every time: the 4 sandbox-only unit tests and the root-only `recovery_peer_operator_contract` test; `scripts/tests` had 134 tests OK each time (see [build round 8c5](#build-round-8c5-12-december)). |
| Build round 8c6, after its repairs | 3 server test targets (`realtime_security_contract`, `turn_configuration_contract`, the server's relay unit tests), `scripts/tests`, and the call-relay test file alone | 3 | No test changed result, and none failed: 80, 11 and 5 passed each time, `scripts/tests` had 155 tests OK and the call-relay file 63. `closing_breakouts_needs_to_outrank_every_occupant_and_creator`, which timed out in round 8c5's full run, passed every time (see [build round 8c6](#build-round-8c6-12-december)). |

The fourth check ran before that round's repairs. The tests the repairs changed or added (8 commits) were run once in the full run, not three times. The desktop shell's tests were not in any repeat-run check.

In every repeat run the only steady failures were tests on the sandbox-only list below.

The second check found a real flaky test: `channel_access_contract::racing_answer_and_cancel_never_leave_a_signalling_link`. Run alone, it failed 4 times out of 15. The cause was in the test's own connection helper, not in the server. The helper expected one exact first message, but a routine "are you there" ping could arrive first. Commit 5b92f54 fixed the helper. After that the test passed 20 out of 20 times alone, and in 10 runs of its whole file.

### Two known weaknesses in the new tests

First, some "a refusal broadcasts nothing" tests can miss a late broadcast. A broadcast is a message the server pushes to other people's screens. These tests send a refused request and then a harmless "barrier" request on the same connection. When the barrier's reply comes back, they check that no broadcast arrived. But the server handles each request in its own background task. If a server bug ever sent the broadcast from a separate task, after the barrier reply, these tests would still pass. They cannot fail by mistake; they could pass by mistake. The repeat-run check named eight such tests from the last round:

- in `realtime_security_contract.rs`: `moderator_cannot_server_ban_from_a_report_but_can_time_out_a_member`, `non_admin_cannot_delete_a_custom_emoji`, `non_staff_cannot_ban_and_nothing_is_revoked_or_broadcast`, `non_staff_cannot_lift_a_server_ban`, `only_the_owner_toggles_reception` and `nobody_can_ban_the_server_owner`;
- in `admin_role_contract.rs`: `non_admin_cannot_list_or_change_lore_roles_or_the_default_policy` and `ordinary_member_cannot_assign_or_remove_badges`.

Earlier repeat-run checks noted the same pattern in older tests and in the switch tests. Most of these tests first wait for the explicit refusal message, which narrows the gap.

Second, two places in the upload code have a pair of checks where each one refuses on its own. One pair is the uploader check when finishing an upload: an early check, and a second check after the upload is admitted. The other is the admin check for branding uploads: before and after the upload body is read. The tests prove the pair holds. For finishing an upload, removing one check of the pair, while keeping the other, would not be detected. For branding uploads, the check before the body is pinned on its own since `5b65d09` by `branding_upload_refuses_a_non_admin_before_reading_the_body`; removing only the check after the body would still not be detected.

### Full test runs over time

A full run here means every test in the `wabi-server` package, with the add-ons included. Each was run once. Each run record quotes a starting point of 1151 passed and 12 failed; that figure has no run record of its own in the evidence.

| Full run, after | Passed | Failed | Skipped on purpose (tests marked to run only when asked for) | Failures not on the sandbox-only list |
|---|---|---|---|---|
| The first fixes | 1182 | 13 | 12 | The fence test, failing on purpose on six open routes (later resolved as described above). |
| The rest of the first fixes (a second batch) | 1208 | 12 | 12 | None. |
| The first review and repairs | 1237 | 13 | 12 | `bots_post_in_a_new_room_only_after_every_human_member_chose_server_readable`. The test's setup relied on an exception an earlier fix had removed. The setup was changed in e56c2ed, with no server change. |
| The rank-rule work | 1326 | 12 | 12 | None. |
| The switch | 1355 | 12 | 12 | None. |
| The missing-refusal tests | 1410 | 13 | 12 | `racing_answer_and_cancel_never_leave_a_signalling_link` timed out once (see below). |
| The round of 10 December, after its repairs | 1443 | 13 | 12 | `concurrent_opposing_parent_changes_cannot_store_a_parent_loop`, added in `9d6f712`, failed while connecting, inside the shared test connection helper. Alone, it failed 1 of 9 runs. The cause was found later in the helper, not the server (see the next row). `racing_answer_and_cancel_never_leave_a_signalling_link` passed. |
| The fix of the test connection helper (`36435a1`, `1ca43db`), at `7fe6412` | 1446 | 12 | 12 | None. `concurrent_opposing_parent_changes_cannot_store_a_parent_loop` passed. |
| Your answers to questions 28, 27 and 29, after their repairs, at `99d2eb1` | 1458 | 12 | 12 | None. |
| Build round 8b1, after its repairs, at `8787575` | 1473 | 13 | 12 | `channel_access_contract::community_voice_never_relays_p2p_call_signaling`. It passed in the run before and now fails every time (this run and 5 of 5 runs alone). A real failure: the change for your answer 20 (`0b8f9bc`) refuses a message this older test relies on. Fixed in build round 8b2 (`5735d8c`, test only). See [build round 8b1](#build-round-8b1-10-december). |
| Build round 8b2, after its repairs, at `2edcfc5` | 1495 | 13 | 12 | `staff_peer_classification_contract::every_rank_helper_call_is_classified`, every time (5 of 5 runs alone, and every repeat run). Its table of rank-helper calls still names two functions that the round's repairs renamed or split (`import_repo` became `import_adoption_allowed` in `3ed3e3c`, `require_announcement_poster` calls `announcement_poster` since `564a1ad`). Fixed in build round 8c1 (`b0cf1ca`, test only). `community_voice_never_relays_p2p_call_signaling` passed. See [build round 8b2](#build-round-8b2-11-december). |
| Build round 8c1, after its repairs, at `14d06fb` | 1504 | 12 | 12 | None. `every_rank_helper_call_is_classified` passed. See [build round 8c1](#build-round-8c1-11-december). |
| Build round 8c2, after its repairs, at `dd7342c` | 1559 | 12 | 12 | None. Of two more full runs for the repeat check, one had 1558 passed and 13 failed: the 12 and `wabi_sync_contract::health_probe_answers` (see the repeat-run table above). See [build round 8c2](#build-round-8c2-11-december). |
| Build round 8c3, after its repairs, at `4922d76` | 1599 | 12 | 12 | None. See [build round 8c3](#build-round-8c3-11-december). |
| Build round 8c4, after its repairs, at `e5af214` | 1606 | 12 | 12 | None. See [build round 8c4](#build-round-8c4-11-and-12-december). |
| Build round 8c5, after its repairs, on the code of `05f76c7` (later commits change only records) | 1617 | 13 | 12 | `realtime_security_contract::closing_breakouts_needs_to_outrank_every_occupant_and_creator`, once, with "socket transport timed out" while its file ran under load (76 passed, 1 failed). It passed 5 of 5 runs alone, and its source did not change in the round. It looks like a timing failure under load, not a logic failure; that is not proven, and the full run was not repeated. See [build round 8c5](#build-round-8c5-12-december). |
| Build round 8c6, after its repairs, at `25b2e7d` | 1625 | 12 | 12 | None. `closing_breakouts_needs_to_outrank_every_occupant_and_creator` passed; the round found its timeout's cause in the test's 3-second limit on each long poll and changed only test code (`087bd9c`, `db21568`). See [build round 8c6](#build-round-8c6-12-december). |

The passed count rose because tests were added. Nobody matched the rise to individual tests. These runs cover the `wabi-server` package only. They did not include the whole workspace, the desktop shell's own tests in `src-tauri`, the crash-injection ("power-loss") tests, or the frontend.

### The 12 tests that fail only in this sandbox

These 12 tests fail in this sandbox for reasons that have nothing to do with the code. They are listed in `.agents/skills/wabi-run-tests/SKILL.md`, which says any failure not on this list must be treated as real.

| Test | Why it fails here |
|---|---|
| `anchor::tests::anchor_serves_embedded_immutable_assets_locally_and_forwards_missing_versions` | Needs a real frontend build; the sandbox has an empty one. |
| `app_router::embedded_immutable_tests::only_exact_public_immutable_paths_are_local` | Needs a real frontend build. |
| `rate_limit::tests::cold_boot_assets_do_not_exhaust_the_unmatched_allowance_but_missing_versions_do` | Needs a real frontend build. |
| `boot_brand_injection::brand_json_cannot_break_out_of_script` | Needs a real frontend build. |
| `boot_brand_injection::injects_brand_into_index_and_deep_links` | Needs a real frontend build. |
| `boot_brand_injection::publication_with_unchanged_mtime_cannot_pin_stale_branding` | Needs a real frontend build. |
| `boot_brand_injection::recomposes_when_policy_changes` | Needs a real frontend build. |
| `boot_brand_injection::rejects_non_hex_accent` | Needs a real frontend build. |
| `boot_brand_injection::stock_server_serves_untouched_shell` | Needs a real frontend build. |
| `listener::tests::explicit_ipv6_loopback_is_preserved` | Needs IPv6 (the newer internet address format); the sandbox has none. |
| `channel_access_contract::failed_retention_write_preserves_policy_and_rolls_back_new_channel` | Needs a non-root user. The sandbox runs as root (the all-powerful system user), which ignores the read-only folder the test relies on. |
| `recovery_peer_operator_contract::allocated_cleanup_failure_closes_admission_and_restart_refuses_remnants` | Needs a non-root user. |

Nothing in the records shows these 12 running on a machine where they could pass.

### The one test that timed out once

In the last full run, one test outside the sandbox list failed: `channel_access_contract::racing_answer_and_cancel_never_leave_a_signalling_link`. It checks that a call answered and cancelled at the same moment leaves no open signalling link (the link two callers use to set up a call). This time it waited 3 seconds for a reply from the test server and gave up. That happened once, while the whole suite was running and the machine was busy. It then passed in four separate re-runs: three times alone, and once with its whole file. This is a different symptom from the earlier connection-helper problem fixed in 5b92f54. The run record (`round6-tests.json`) calls it very likely a timing flake under load, but not proven.

A possible cause was found later. In the source of the Socket.IO library the server uses (socketioxide 0.16.3), the server sends the client its "you are connected" message before it runs the server's own connect step, where the event handlers were set up. So a message the client sends straight away, such as "join", could be missed, and the test would then wait for a reply that never comes. On 10 December a second AI reader confirmed this defect in the code, and it was fixed on the branch: every handler is now set up before the "connected" message, and an early message is held until the connect step has finished (`da03c70`; see [After the report: the round of 10 December](#after-the-report-the-round-of-10-december)). Whether this defect caused this one timeout is not proven; the measurements of the separate investigation are still not in the evidence files. In the full run after the fix, this test passed.

### The frontend checks

The frontend is the web app people see. Two kinds of check were run on it.

The first is `bun run check`, which looks for type and template errors. In this sandbox it reports 4 errors. All 4 are the same: the module `xlsx` (a spreadsheet library) is missing, in `src/lib/workspaces/sheets`. The sandbox's network proxy refuses to download that library. `.agents/skills/wabi-run-tests/SKILL.md` documents exactly these 4 errors as a sandbox issue, and one fix record calls them the known baseline. So they were there before the audit and were not caused by it.

The second is unit tests for the code behind the switch's screens. The records show these were run and passed in the sandbox:

| Test file | Last recorded result |
|---|---|
| `frontend/src/lib/staffPeerActions.test.ts` | 18 passed, 0 failed |
| `frontend/src/lib/channelStore.voicePolicy.test.ts` | 10 passed, 0 failed |
| `frontend/src/lib/components/userListHelpers.rank.test.ts` | 8 passed, 0 failed |
| `frontend/src/lib/components/userPopoutModel.test.ts` | 18 passed, 0 failed |
| `frontend/src/lib/forumIdentity.test.ts` | 4 passed, 0 failed |

When the switch's screens were first built, the whole frontend unit suite was also run once: 3635 passed, 3 skipped, 1 failed and 1 error. The failure and the error both come from the same missing `xlsx` library; the record says no test itself failed. After that whole-suite run, four more commits changed frontend code. After them only the single test files in the table above were run, not the whole suite. That was the state when this report was written. Later rounds changed frontend files again and ran the whole suite: 3663 passed after your answers to questions 28, 27 and 29, 3681 passed after build round 8b1, and 3687 passed after build round 8b2, each time with the same one failure and one error from the missing `xlsx` library (see those sections).

### What was not tested

- Nobody looked at any screen in a real browser. Unit tests and type checks do not show what a person sees.
- Nothing ran on a real phone, tablet or desktop app.
- No real call between two devices was made. The call tests talk to a test server from inside one test program.
- No real push notification was delivered to a device.
- The 12 sandbox-only tests were not run where they could pass, at the time of this report. In GitHub's run of 13 December no Rust test failed; whether these twelve were among those that ran was not checked by name.

### Has GitHub's own test system run on this branch?

GitHub's API shows no check runs for the branch head when this report was first written (d6d4651), and its combined status was "pending" with zero status reports. The same holds for the commit that added this report (f163ff6): zero check runs. There is no pull request for this branch, and the repository's test setup runs on pushes to `main` and on pull requests, so the branch has not been tested there. Checked again on 10 December at `014efec`: zero check runs, combined status "pending" with zero reports, and still no pull request.

**Since then:** GitHub's checks ran twice on this work. On 13 December on pull request 435's head `4573741`: 25 passed, the whole Rust test suite among them, 3 were skipped and 3 failed, none because of that pull request. On 22 December on pull request 436's head `adff8ad`: 31 passed, 3 were skipped, one had not started when it was merged, and the code scan failed. No checks are recorded for the work after that.

## Decisions waiting for the owner

These are choices about how your community should work, and the audit could not make them for you. Each one has a recommended answer, marked (a). On 10 December you answered them. Your answers, and the agent's reading of each, are written down in the plan (`docs/plans/2026-12-08-authorization-adjudication.md`); your later replies the same day settled questions 4, 10, 19, 24, 38, 45 and 46 as well. Your answers to questions 28, 27 and 29 are built on the branch (not merged, not deployed); see [The owner's answers to questions 28, 27 and 29](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december). Build round 8b1 then built your answers to questions 38, 18, 20, 11, 8 and 4, the bot part of 22 and the server part of 6; see [Build round 8b1](#build-round-8b1-10-december). Build round 8b2 built your answers to questions 39, 30 and 35, the message part of 14 and the first part of 45, and settled 46 by leaving the route as it is; see [Build round 8b2](#build-round-8b2-11-december). Build round 8c1 built your answer to question 1 and your fifth reply's answer 4 (an extension of question 27); see [Build round 8c1](#build-round-8c1-11-december). Build round 8c2 built the server part of your answers to questions 2, 9, 10 and 12 and the defect fix in 24; see [Build round 8c2](#build-round-8c2-11-december). Build round 8c3 built your answers to questions 42, 43 and 44; see [Build round 8c3](#build-round-8c3-11-december). Build round 8c4 built your later answers on private access (sixth reply, 13; seventh reply, P1 in part and P2) and on the call relay (ninth reply, F3); those questions are not in the list below, and the first of them is marked answered under [build round 8b1's new questions](#new-questions-for-you); see [Build round 8c4](#build-round-8c4-11-and-12-december). Build round 8c5 repaired the restore guide for question 42, changed the console door's limits and warnings under question 44, and built your sixth reply's answers 14 and 16; see [Build round 8c5](#build-round-8c5-12-december). Build round 8c6 built no new numbered answer: it repaired the F3 work and built the recommended side of N2, which you then chose on 12 December; see [Build round 8c6](#build-round-8c6-12-december). Each question that is built carries an "Answered" line below. Nothing has been built for any other answer yet. The questions below are kept as they were asked.

To answer, reply with one line, for example: "all a except 7b, 23c". That example means (b) for question 7, (c) for question 23 and (a) for every other question.

Questions 1 to 45 come from the audit's list of open questions. Question 46 was found at the very end and is added here. For the (a) of each of questions 1 to 45, a build plan was written and then checked against the code by a second AI reader. Question 46 has only a short estimate in this report. No build plan was written or checked for it. No human security reviewer has read it, and nobody has tried any of these changes in a real browser or on a real device.

How to read each question:

- **Today** is what the code on the branch does now. Where the first wording of a question turned out to be out of date, this section says so and gives the corrected version.
- **If you choose (a)** gives the points you most need to know, then the size of the work. Each build task is rated small, medium or large.
- **Keeps things as they are** means (a) changes no behaviour. At most it adds a test, so that a later change cannot alter the behaviour by accident.
- **Stored-data change** means the upgrade is one-way. Take a backup with the server stopped before you install it.
- **Needs your devices** means part of the check can only be done by you, on your own phone, computer or server.

Most plans also list a short hands-on check: 38 of the 51 build tasks list one, 30 of them in a real browser; the others need a phone, the desktop app, your server or a script.

### Guests

A guest is a visitor who joins without registering an account.

**1. Should guest access start switched off until you turn it on?** Servers that never saved this setting would switch to off too.
- Today: if no setting was ever saved, guests are allowed. Any visitor can get a guest login, see the member list and read ordinary channels.
- (a) Off until you switch it on. *Recommended:* a new community expects channels to be for members only, and you can still open them to guests on purpose.
- (b) On, with a clear warning during setup.
- If you choose (a): a server that never saved a guest setting stops taking new guests as soon as the update is installed. Guests already inside are not signed out by this change alone; question 2 covers that. The "Allow guest access" box on the first-run setup screen starts unticked. Size: small, 1 build task.
- **Answered 10 December: (a).** Built on the branch in `2601bda`, with a server unit test repaired in `14d06fb`: with no saved setting, or a saved one without `allowGuest` true, a guest gets 403 and no account is made, and the first-run box starts unticked. One difference from your words: any admin, not only you, can still switch guests on, as before; that, and servers where `allowGuest` true was saved without anyone choosing it, are [new questions](#new-questions-for-you-from-build-round-8c1). No longer waiting. See [build round 8c1](#build-round-8c1-11-december).

**2. When you switch guest access off, or turn on invite-only, closed or raid mode, should guests already inside be signed out?** (Raid mode is the emergency setting for a flood of unwanted visitors.)
- Today: switching guests off only stops new guests. Guests already inside keep their login and their powers with no end date.
- (a) Sign them out within about 15 minutes (the limit the question names; in practice the check below runs about once a minute). *Recommended:* off should mean off, and during a raid this is your quick way to clear guests out.
- (b) Let them stay until they leave.
- If you choose (a): a background check that runs about once a minute signs guests out. Switching guests off, choosing Invite only and turning on raid mode all sign guests out. Choosing "Closed" alone does not, because today's Closed button leaves the guest switch as it was, so you would also switch guest access off. Size: medium, 1 build task.
- **Answered 10 December: both, chosen at the moment of closing; "sign them out now" is preselected.** The sign-out half is built on the branch in `eafd701`, repaired in `3738d36`. Unlike the text above, it is not a 15-minute limit: guests are signed out when the setting is saved, when raid mode starts, at startup and on every 60-second pass, and a Closed join mode counts as closed whatever the guest switch says. A guest whose account is being made at that moment is refused. A call relay password already handed out stays valid until it runs out, and a call on the experimental LiveKit relay is not ended. The gentler notice with a grace time is not built yet. See [build round 8c2](#build-round-8c2-11-december).

**3. Should guests be able to ring any member with a call and a phone alert, even someone they have never talked to?**
- Today: any account, guests included, can ring any existing account and set off a push alert (a notification on their phone).
- (a) No, guests cannot start calls. *Recommended:* this protects members from unwanted calls by visitors, and members still ring each other freely.
- (b) Only people who already share a DM or group.
- (c) Yes, anyone can ring anyone, as today.
- If you choose (a): guests can still answer a call and join a group call that is already running. They can no longer start a direct call, start a new group call or ring people. Size: medium, 1 build task.
- Needs your devices: the check uses a phone with alerts switched on.

**4. Should guests be able to start, pause, cancel or take over work by a project's assistant bot?**
- Today: a guest in a project channel can ask the assistant for work, which runs on your paid AI provider. The guest can also pause, cancel or take over members' work.
- (a) No, registered members only. *Recommended:* assistant work costs you money and edits project content, and other members-only tools already refuse guests.
- (b) Yes, guests may use the assistant.
- If you choose (a): guests can still see the list of assistant runs. In place of the request form, they see a line telling them to register. Size: small, 1 build task.
- **Answered 10 December: (a).** Built on the branch in `b5a01bb`: the server refuses a guest's request and a guest's pause, cancel, takeover or resume, and the screen shows guests one line in place of the form. Guests still see the list of runs. No longer waiting. See [build round 8b1](#build-round-8b1-10-december).

**5. When Lore is set to "open", should guests be able to add, change or delete files in a channel's Lore project?** ("Open" is Lore's default setting: every account in the channel gets every Lore right except Lore admin rights. Lore rights can also be handed out through Lore roles.)
- Today: under open Lore, a guest can upload, change and delete project files, although guests are blocked from every other kind of upload.
- (a) No, block guests from changing Lore files. *Recommended:* it matches the existing rule that guests cannot upload files anywhere else.
- (b) Yes, allow it.
- If you choose (a): the block holds even if someone gave the guest a Lore role. Under open Lore, a guest can still do project actions that do not add or remove a file, such as locking, branching, merging, approving a review or importing. Say so if you want those closed too. Files a guest already uploaded stay in the history. Size: medium, 1 build task.

**6. You blocked guests from adding reactions. Should guests also be blocked from voting forum posts up or down?**
- Today: a guest who joins a forum can vote any post up or down.
- (a) Yes, block guest votes too. *Recommended:* votes are the forum's reactions, and visitors should not push the rankings.
- (b) No, let guests vote.
- If you choose (a): votes that guests have already cast stay in the score, because the score keeps only totals. Size: small, 1 build task.
- **Answered 10 December: (a).** The server part is built on the branch in `e99b284`: a guest's vote is refused and not counted. The forum screen is not changed yet, so a guest who tries to vote sees the server's refusal. No longer waiting. See [build round 8b1](#build-round-8b1-10-december).

**7. Guests cannot upload a profile picture, but they can link to one on the web. Should guests be allowed a custom picture or banner at all?**
- Today: a guest can set any image on the web as their picture, banner or overlay, and every member's app then loads that image from the outside site.
- (a) No, guests keep the default picture. *Recommended:* it matches the no-upload rule and stops visitors showing outside images to everyone.
- (b) Yes, guests may link a picture.
- If you choose (a): a guest who has already set a picture keeps it until they clear it or the guest account expires. Guests can still change their name, colour, bio and status. Size: medium, 1 build task.

**8. Should guests and bots be able to see your helper machines and their home-network addresses?**
- Today: any signed-in account, guests and bots included, can fetch the helper machines' names, abilities and local network addresses.
- (a) No, registered members only. *Recommended:* guests and bots do not use the local speed-ups, and the list reveals internal addresses.
- (b) Yes, everyone signed in.
- If you choose (a): no Wabi app calls these two routes today, so nobody's app changes. A guest or bot in a call can still learn the address of the one helper that carries that call, because that is how the call connects. Size: small, 1 build task.
- **Answered 10 December: (a).** Built on the branch in `c977ad1`. The round's sweep then found that the media room routes and `/api/media/runtime` still gave a helper machine's address to bots, and the second also to callers who are not signed in; both were closed in `8787575`. So, unlike the text above, a bot no longer learns the address of the helper that carries a call. A guest still does, as the agent's choice for this answer allows. No longer waiting. See [build round 8b1](#build-round-8b1-10-december).

### Accounts and sign-in

**9. Should Wabi refuse a new name that only looks like an existing one, such as the same letters from another alphabet?**
- Today: exact copies and invisible characters are refused. Look-alike letters pass, for example "admin" spelled with a Cyrillic "а" next to an existing "admin". Accounts that already clash stay as they are.
- (a) Yes, refuse look-alikes and give you a list of existing clashes. *Recommended:* this stops someone posing as you or an admin with a name that looks identical.
- (b) No, refuse exact copies only.
- If you choose (a): some honest names will be refused too, for example "barn" when "bam" exists, or "lan" when "Ian" exists. Existing accounts are never renamed or blocked. The check adds one open-source library that holds Unicode's official table of look-alike characters (MIT/Apache licence). Size: medium, 2 build tasks.
- **Answered 10 December: a setting; the default refuses look-alikes and lists clashes for you.** The refusal is built on the branch in `9363348`, repaired in `8b5be45`, and is always on for now: the setting to relax it and your list of existing clashes are later tasks. The check uses three small libraries, not one. The web profile screen does not yet show why a rename was refused. See [build round 8c2](#build-round-8c2-11-december).

**10. When an admin resets a member's password, should the member be told that staff did it, with a record kept?**
- Today: the admin re-enters their own password and resets the member's password. The member is only signed out and is never told why. Nothing records who reset whom.
- (a) Yes, tell the member and keep a record. *Recommended:* it keeps the admin reset you approved, but makes misuse visible to the person affected.
- (b) Let only you reset members' passwords.
- (c) No, keep it as today.
- If you choose (a): at every sign-in, the member is told that a staff member reset their password, and when, until they set their own. You see who did it in a list. The record goes in a new small file in the data folder, which a normal data-folder backup includes. No database change is needed. If the record cannot be saved, the reset is refused. Size: medium, 2 build tasks.
- **Answered 10 December: (a).** The server half is built on the branch in `269aa26`, repaired in `30923e8`: the reset is recorded first, the member's password-login answer carries the notice, and only you can read the list. No screen shows either yet, so no member is actually told until the client task is built (round 8f). No entry is ever dropped. Not waiting for your answer. See [build round 8c2](#build-round-8c2-11-december).

**11. Should making someone an admin, and creating, renewing or giving channels to a bot, ask for your password again first?**
- Today: the first wording ("only you can do these") is partly out of date. A signed-in session is enough for both actions, so someone who steals your session could create a bot key that keeps working afterwards. Also, an admin listed in the server's configuration file can give itself the stored admin role, so "only you" is not fully true.
- (a) Yes, ask for my password again. *Recommended:* these powers outlive "sign everyone out", so a stolen session alone should not be able to create them.
- (b) Only for bots.
- (c) No, the signed-in session is enough.
- If you choose (a): Wabi asks for your password when you make someone an admin and when you connect an AI app to a project. Your own scripts that create bots, renew their keys or give them a channel must first get a password proof (a short-lived token you get by typing your password again) that lasts 10 minutes. One test script in the automatic build checks is updated to match. A configuration-file admin giving itself the admin role is a separate gap, and this answer does not close it. Size: medium, 3 build tasks.
- **Answered 10 December: (a).** Built on the branch in `f85e8ff` (making an admin), `3b6b648` (bots) and `ae62535` (the web screens), repaired in `b196e9c` and `146706a`. One difference from the text above: for these actions the password proof must be at most 2 minutes old, not 10. The app has no screen for renewing a bot's key. Nobody has tried the password prompts in a real browser. No longer waiting. See [build round 8b1](#build-round-8b1-10-december).

**12. When someone is banned, has their password reset or is signed out everywhere, should phone notifications to their devices stop?**
- Today: their devices keep getting notifications, showing sender and room names, after a ban or a sign-out.
- (a) Yes, stop them; I will test on a real phone. *Recommended:* a banned or signed-out person should not keep seeing who writes where.
- (b) No, leave it as today.
- If you choose (a): after "sign everyone out", every phone stops getting notifications until its owner signs in again. Signing in turns notifications back on by itself. A phone that registered in the same second as an earlier sign-out may need to sign in once more. Size: medium, 1 build task.
- Needs your devices: delivery to a phone can only be checked on a real phone.
- **Answered 10 December: (a).** Built on the branch in `f5bc91d`, repaired in `646e7f3`; since `6c16dc3` signing out one sign-in also stops its devices. A phone signed out by sign-everyone-out stays silent until Wabi is opened and signed in. In the web and desktop app, signing out does not yet reach the server's sign-out, so it ends no sign-in there and removes a device's push record only through the app's own unsubscribe (round 8f). Nobody has tried it on a real phone; that check is still yours. No longer waiting. See [build round 8c2](#build-round-8c2-11-december).

### Admins and moderators

**13. When someone is muted in a channel, should that stop every kind of posting there (files, whiteboards, wiki pages, gallery, votes), as a timeout does?**
- Today: a mute stops chat, forum posts and reactions. A muted member can still upload, draw on whiteboards, edit wiki pages and vote.
- (a) Yes, the same as a timeout. *Recommended:* a muted person should not keep posting through a side door.
- (b) No, a mute stops only chat-style posts.
- If you choose (a): no button in any Wabi app places a channel mute today, so most servers see no difference until one exists. The first wording said a moderator places the mute; in fact only admins and you can, and only in a voice channel. With "Admins can act on other admins" switched on, an admin's mute of another admin would then also block that admin's writing in that one channel. Size: small, 1 build task.

**14. Should only moderators and above be able to post in Announcement channels?**
- Today: "Announcement" is only a label. Any member or guest who joins can post there.
- (a) Only moderators and above post. *Recommended:* announcements are normally for staff, and ordinary channels stay open to everyone else.
- (b) Anyone who joins may post.
- If you choose (a): no screen creates an Announcement channel today. The #announcements channel from first-run setup is an ordinary text channel and stays open to everyone. Bots could no longer post in Announcement channels, because a bot holds no staff rank. Members could no longer edit their earlier messages there. Size: medium, 1 build task.
- **Answered 10 December: (a); your later answer added that members read and react, nothing else.** The message part is built on the branch in `2d6d247`, repaired in `564a1ad`: in an Announcement channel only a moderator, an admin or you post, edit a message, start or reply to a forum thread, edit a forum post, or promote a message to Lore; members, guests and bots are refused on every message path. Not built yet: the other writes there (uploads, gallery, albums, wiki, boards, votes, games, shares, Lore writes) and the composer note. No longer waiting. See [build round 8b2](#build-round-8b2-11-december).

**15. With "Admins can act on other admins" switched on, should admins also be able to time out or channel-ban each other?**
- Today: the first wording said the switch was "not built yet". That is out of date: the switch is now built on the branch. It is off by default, and only you can turn it on. Timeouts and channel bans on an admin are still yours alone; another admin who tries is refused. A test proves this for timeouts. No test yet covers channel bans, or lifting a timeout or ban, between admins.
- (a) No, those stay yours alone. *Recommended:* it keeps the switch small, and it can be widened later without changing stored data.
- (b) Yes, they follow the switch too.
- If you choose (a): keeps things as they are. One test is added for channel bans and for lifting them. If you also choose (a) on question 13, an admin's mute of another admin would act much like a timeout in that one channel. Size: small, 1 build task (a test only).

### Safety and reports

**16. Should the automatic word filters be able to time out or ban an admin?** (Word filters are rules that act on their own when a message contains a chosen word. They never touch you.)
- Today: any admin can write filter rules. A match times out or bans anyone except you, other admins included.
- (a) No; an admin's message is just blocked. *Recommended:* an admin must not be able to restrict another admin by writing a rule, and the bad message is still stopped.
- (b) Only you may write timeout or ban rules.
- (c) Yes, as today.
- If you choose (a): an admin can keep retrying a blocked word with no automatic consequence. This also covers rules you write yourself, because rules do not record who wrote them. Moderators and members are timed out and banned by rules as today. Size: small, 1 build task.

**17. Should moderators see only reports from rooms they can open, with quotes from private chats kept to you and admins?**
- Today: every moderator sees every report, including reporter names, quoted text from private chats and messages from admin-only rooms.
- (a) Only rooms they can open, and no private-chat quotes. *Recommended:* it keeps private-chat text and restricted rooms away from people who otherwise could not see them.
- (b) Every report, as today.
- If you choose (a): moderators stop seeing reports from admin-only rooms, from rooms they are banned from, and from DMs and groups they are not in. For a DM or group they are in, they see the report but not the quoted text. Size: large, 1 build task, shared with question 18.

**18. When a member reports a moderator's or admin's message, may that staff member see who reported them and close the report themselves?**
- Today: the reported staff member sees the reporter's name and can change or close a report about their own message.
- (a) No. Hide the reporter and let someone else handle it. *Recommended:* nobody should judge a complaint about themselves or learn who complained.
- (b) Yes, as today.
- If you choose (a): this does not cover you. Nobody outranks you, so you still see and close reports about your own messages, otherwise they could never be closed. The reported staff member still sees the report, its reason and the discussion, and may comment. Size: built in the same large task as question 17.
- **Answered 10 December: (a), read as: the staff member sees nothing of a report about their own message.** Built on the branch in `b11b269` and repaired in `861a172`, on its own and not together with question 17. One difference from the text above: the reported staff member no longer sees the report, its reason or the discussion, and cannot comment. That follows the agent's choice recorded in the plan, which you can change. No longer waiting. See [build round 8b1](#build-round-8b1-10-december).

### Voice and calls

**19. When someone is muted, deafened or timed out in a voice room, should that also apply in its breakout rooms?**
- Today: a ban carries into breakout rooms, but a mute, deafen or timeout does not.
- (a) Yes, it carries into breakouts. *Recommended:* bans already carry over, and a moderator who silences someone expects it to hold in the breakouts.
- (b) No, each breakout is separate.
- If you choose (a): a restriction placed in the main room applies in every breakout under it, and can be lifted only in the main room. Nothing new is stored. The server does a little more work for each audio packet it passes on. Size: large, 1 build task.
- Needs your devices: the check uses several devices and an experimental build with LiveKit (an optional separate media server for voice and video).

**20. When someone is server-muted in a voice room, should they still be able to share their screen (with sound) and their camera?**
- Today: the first wording ("on the built-in relay only the microphone is blocked") is out of date. (The built-in relay is the server's own media relay for voice rooms. It is not the TURN relay of question 22.) The built-in relay already drops everything a server-muted member sends, camera and screen included, and LiveKit gives them nothing to send. The remaining gap is the browser-to-browser screen share used in voice rooms, which never checks the mute.
- (a) Block everything they send, on every kind of call. *Recommended:* one rule for every kind of call, so nobody can talk through a shared window.
- (b) Block voice and screen sound, but allow the picture.
- (c) Block only the microphone.
- If you choose (a): a server-muted member who tries to share their screen gets a refusal, in English only. A share that connected before the mute keeps running until it ends. Option (c) would loosen checks that exist today. Size: small, 1 build task.
- **Answered 10 December: (a).** Built on the branch in `0b8f9bc` for starting a share. A share that connected before the mute still keeps running; ending it is a later task. The change broke an older test, which build round 8b2 fixed in `5735d8c` (test only). No longer waiting. See [build round 8b1](#build-round-8b1-10-december).

**21. When an admin makes a voice room listen-only, should you and admins still be able to speak there?**
- Today: any admin can make a room listen-only, and then nobody can speak there, you included.
- (a) Yes, you and admins can still speak. *Recommended:* admins keep the ordinary room setting, but it cannot silence you.
- (b) Only you may make a room listen-only.
- (c) No, it silences everyone, as today.
- If you choose (a): you and every admin join as speakers. Moderators, members and guests only listen. A timeout or server mute still silences an admin. Size: small, 1 build task.
- Needs your devices: the check uses two real devices.

**22. Call relay passwords go to bots too, and last 24 hours even after a ban. What should change?** (The relay, called TURN, is a server that carries call traffic when two devices cannot connect directly.)
- Today: any signed-in account, bots included, gets a relay password that is valid for 24 hours and cannot be cancelled.
- (a) Refuse bots and shorten it to about 2 hours. *Recommended:* bots do not join calls, and a shorter life makes a ban take effect sooner.
- (b) Only shorten it.
- (c) Leave it as it is.
- If you choose (a): after a ban, the account can keep using the relay for at most 2 hours. The cost: browsers do not yet fetch a fresh relay password during a call. So a direct call, a group call, a voice-room screen share that falls back to browser-to-browser, or a direct file transfer that goes through the relay and lasts longer than about 2 hours may drop. Voice and video in community voice rooms are not affected. Size: small, 1 build task.
- Needs your devices: checking that cost needs a relayed call kept open for over 2 hours.
- **Answered 10 December: left to the agent's judgement, read as (a).** The bot part is built on the branch in `8c51bb5`. The password still lasts 24 hours: shortening it waits for a test on a real relay server, which the sandbox does not have. No longer waiting for your answer. See [build round 8b1](#build-round-8b1-10-december).

### DMs and groups

**23. Inside private chats and group chats, who should be able to pin messages?**
- Today: only a participant who is also you or a server admin can pin there.
- (a) Every person in the chat. *Recommended:* server rank gives no extra power inside private chats, and pinning is an ordinary chat feature.
- (b) Nobody.
- (c) Only server admins in the chat, as today.
- If you choose (a): anyone in a DM or group can pin or unpin any message there. Pins are still kept only in the server's memory, so they disappear when the server restarts. Size: small, 1 build task.

**24. When someone deletes a private chat, should its messages be erased for both people?**
- Today: deleting a DM keeps its messages. Opening a new DM with the same person brings the history back, even messages whose keep-time had run out.
- (a) Erase for both, permanently. *Recommended:* people expect delete to mean delete, and expired messages should never come back.
- (b) Hide only; the history returns on reopen.
- If you choose (a): the messages are marked deleted and no longer served, as with the "clear channel" button. The server's internal event log still holds the original records, as it does for every deleted message today, so someone with access to the server's disk could still recover messages that were not encrypted. Whiteboards, albums, wiki pages and attached files are not removed. They come back if either person opens a new DM with the other. Size: medium, 1 build task.
- Needs your devices, if you use them: a phone or desktop app that was offline during the delete.
- **Answered 10 December, in your second reply: delete for me only, and expired messages never return.** The defect part is built on the branch in `d96d3e2`, repaired in `7353e20`: starting a deleted DM again first deletes its expired messages, or refuses to open it. Delete-for-me-only is not built yet. See [build round 8c2](#build-round-8c2-11-december).

**25. Should anyone, guests included, be able to send a direct file offer to any person on the server, even a stranger?**
- Today: any account can pop up a direct file offer on any active account, with a file name and size it chooses.
- (a) Only between people who share a DM or group. *Recommended:* strangers cannot push file prompts such as "invoice.exe" at members.
- (b) Members to anyone, but not guests.
- (c) Anyone to anyone, as today.
- If you choose (a): no button in the app starts a direct file send today, so ordinary users see no difference. The change stops a modified app from pushing offers at strangers. Block lists are still not checked; that is a separate question. Size: medium, 1 build task.

**26. When people add a bot to their DM or group, may the bot post shared notes, whiteboard drawings and album items there on its own?**
- Today: a bot in a DM or group can post these at any time, without being mentioned, and they are not logged as bot activity.
- (a) No, bots only send messages there. *Recommended:* private chats stay in the members' hands, and bot messages already follow trigger rules and the bot log.
- (b) Yes, as today.
- If you choose (a): bots can still read notes, whiteboards and albums there. They also lose the ability to remove notes they wrote earlier, and members cannot remove a bot's old note either. In older DMs and groups that accept server-readable text, a bot can still write wiki pages, gallery posts and forum threads. Size: medium, 1 build task.

### Your reach into private chats

**27. Should you, as owner, be able to permanently remove a file shared inside a private chat you are not in?**
- Today: you can remove any file, private-chat files included. Admins are refused there.
- (a) Yes, after a confirmation that names the chat, and logged. *Recommended:* as host you may need to take down an illegal file, and the confirmation and log keep it deliberate.
- (b) Yes, as today, with no confirmation.
- (c) No, never inside private chats.
- If you choose (a): removal takes two steps in Admin > Storage: the server names the chat, then you confirm. Each confirmed removal is written to a new log file in the data folder. There is no screen for reading it in the app. If the log cannot be written, the removal is refused. Size: medium, 1 build task.
- **Answered 10 December: (a), and a direct person-to-person transfer must not be visible to staff.** Built on the branch in `655da31`, `1e714e2` and `85110c6`, repaired in `cc6161b`. Your fifth reply added that admins outside a private chat should not see its files; built in build round 8c1 (`fca84fe`, `ea1583f`, `3c178cf`) for Admin > Storage, the uploads list, the revoke refusal and the blob list. No longer waiting. See [what was built](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december).

**28. Should staff outside a private group call see that it is happening, and should you be able to force-end it?**
- Today: every admin sees all live calls, private ones included, and you can end any of them.
- (a) Hide private calls; only their members end them. *Recommended:* server rank gives no new power inside a DM or group, and a call stores nothing that needs removing.
- (b) Only you see them and can end them.
- (c) Keep it as today.
- If you choose (a): no screen uses these two routes today, so nobody sees a visible change. The helper-machine status page still counts every call on each machine for admins, without names. Size: small, 1 build task.
- **Answered 10 December: (a), with no "stop all calls" button.** Built on the branch in `ba29587`, `5978a50`, `c07043d` and `5fe9989`, repaired in `0c53eb4`, `f7ca5ca` and `476ae6d`. No longer waiting. See [what was built](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december).

**29. When members add your bot to their private chat, should your bot settings page show that chat's name?**
- Today: your bot settings list every channel the bot is in by name, private chats included.
- (a) Show only how many private chats it is in. *Recommended:* private chats stay private from server rank, and you can still see that the bot is in use.
- (b) Keep showing their names.
- If you choose (a): no screen uses this list today. Whoever holds the bot's key can still see those chats by acting as the bot. The bot's activity log still lists the id of each DM where it posted, and a DM's id reveals the two people's account numbers. Size: small, 1 build task.
- **Answered 10 December: (a).** Built on the branch in `3f0a147`; the other bot settings routes were repaired in `99d2eb1` so they no longer tell you whether two people have a DM. No longer waiting. Whether the activity log should keep showing chat ids is a new question. See [what was built](#after-the-report-the-owners-answers-to-questions-28-27-and-29-10-december).

### Content and uploads

**30. In a channel wiki, who should be able to delete a page?**
- Today: anyone taking part in the channel, guests included, can delete any page, and there is no undo.
- (a) The page's author, or a moderator or above. *Recommended:* it matches gallery and forum deletion, and editing stays open, but one person cannot wipe the wiki.
- (b) Anyone in the channel, as today.
- If you choose (a): staff can delete someone else's page only if they rank strictly above its author, and the admins-on-admins switch does not change that. In a DM or group, only the author can delete. No Wabi app has a wiki delete button today. Size: small, 1 build task.
- **Answered 10 December: (a).** Built on the branch in `fd06cd6`, with a bot's refusal kept off a lock in `2edcfc5`: only the page's author, or a server moderator, admin or you who strictly outrank the author, outside DMs and groups, can delete a page. Channel, project and channel-role creators without server staff rank can no longer delete other people's pages. Editing stays open to every participant. No longer waiting. See [build round 8b2](#build-round-8b2-11-december).

**31. If a member adds someone else's chat picture to an album, should they be able to take it out again?** This needs a change to stored data.
- Today: they cannot. Only the picture's uploader, the album's owner, or (outside DMs and groups) you or staff who outrank the uploader can remove it.
- (a) Yes, record who added each item. *Recommended:* people expect to undo their own additions, and it is one small, planned storage change.
- (b) No, leave it as today.
- If you choose (a): **stored-data change: one-way upgrade, back up first.** New album items are saved in a new format that older server versions cannot read. You can roll back only by restoring a backup taken with the server stopped. An experimental replication copy running an older version stops at the first new item. The first start after the upgrade rebuilds the read index (the lookup tables the server builds from its stored history) and may be slow. Items added before the upgrade keep today's rule. Everyone who can see an album can see who added each new item. Size: medium, 2 build tasks.

### Lore and projects

In Lore, rights are separate from server rank. "Commit rights" let someone change a project's files. "Lore admin rights" let someone manage projects and access. You, admins, and anyone you give a Lore role that includes Lore admin rights (called a Lore manager below) hold Lore admin rights.

**32. When a member asks a project's assistant for work and picks the bot and AI company, may other members switch it to another bot?**
- Today: any project member can pause someone's request and restart it on another bot, sometimes one run by another AI company.
- (a) No, only the requester or an admin; others may still pause or cancel. *Recommended:* the requester chose which AI company sees their request, and others should not change that.
- (b) Yes, any project member.
- If you choose (a): an admin can move a request only if they outrank the requester. Other members can still pause, cancel, take over and resume the work on the same bot. The web app still lists other bots' computers and shows a refusal if one is picked. Size: small, 1 build task.

**33. Should an admin be able to start assistant work in a private project they can only see because they are an admin?**
- Today: yes. Admin access lets them start work there without joining.
- (a) No, they must join the project first. *Recommended:* joining is visible to the project's members, and a silent admin bypass is not.
- (b) Yes, as today.
- If you choose (a): this applies to you as owner too. Work queued before the change is not cancelled. Size: small, 1 build task.

**34. In Lore, who may break a file lock that someone else holds?**
- Today: anyone with the Lore lock right can release anyone's lock. Wabi never checks who holds it.
- (a) Only the holder, someone ranked above them, or Lore admins. *Recommended:* a lock protects someone's unfinished work on a file that cannot be merged.
- (b) Anyone with the lock right, as today.
- If you choose (a): Wabi keeps a new small file in the data folder that records who holds each lock; include it in your backups. Locks taken before the update can then be released only by a Lore admin or you. A lock is a notice, not a barrier: Wabi does not check locks when files are uploaded. Size: medium, 1 build task.

**35. Should bringing back an unlinked Lore project, or importing over an existing empty one, need Lore admin rights, as changing an existing project does?**
- Today: any member who can commit can bring back an unlinked project with its history by creating it again, or import over a plain member's empty project. (Linking an unlinked name through the separate link route already needs Lore admin rights since commit `636f95a`; the create, import and register-mirror routes do not.)
- (a) Yes, it needs Lore admin rights. *Recommended:* unlinking already needs Lore admin, so undoing it or taking a project over should too.
- (b) No, commit rights are enough.
- If you choose (a): members without Lore admin rights, moderators included, can no longer import into an empty project they made themselves; they ask a Lore admin. Registering an outside mirror over an unlinked project's kept files also needs Lore admin rights. A member you made a Lore manager can bring back any unlinked project, even yours, and becomes its creator. Size: small, 1 build task.
- **Answered 10 December: left to "standard GitHub conduct", read as (a).** Built on the branch in `adba6ca` (bringing back an unlinked project through create, link or mirror), `5b6a6c1` (importing over an existing project) and `98c95ab` (linking a name over an existing project, the agent's choice in the plan), repaired in `3ed3e3c` and `f344565`. No longer waiting. See [build round 8b2](#build-round-8b2-11-december).

**36. A plain member you made a Lore manager can delete other plain members' Lore projects and access. Should they keep that power?**
- Today: Lore managers can act on any plain member's projects and access. Staff are protected from them.
- (a) Yes, leave it as it is. *Recommended:* you hand out Lore manager rights on purpose, and Lore teams rely on them.
- (b) No, only the creator or server staff.
- If you choose (a): keeps things as they are. One test records today's rule, so that it cannot change by accident. Size: small, 1 build task (a test only).

**37. In a Lore project, may a bot approve, reject or merge uploads waiting for review, including its own?**
- Today: if Lore is set to "open", or if a bot holds a Lore role that can approve, the bot can approve, reject or merge with no person looking.
- (a) No, only people handle reviews. *Recommended:* promoting a file already refuses bots, so a person stays in charge of what reaches the main line (the project's main version).
- (b) Yes, as today.
- If you choose (a): a bot can no longer merge any Lore branch. Any automation that uses a bot to approve stops working. With review switched off (the default), a bot's uploads still go straight onto the main line. Size: small, 1 build task.

### Invites and public pages

**38. Should anyone on the internet who knows a file's fingerprint be able to download it, and see its name and uploader, without signing in?**
- Today: yes. Stored files and their details are served to anyone with the fingerprint, because helper machines fetch them that way.
- (a) Signed-in people and your helper machines only. *Recommended:* private-chat files and uploader details should not depend only on a hard-to-guess link.
- (b) Leave it open.
- If you choose (a): helper machines that copy files must run the updated program first. Any signed-in account, guests and bots included, can still fetch any file whose fingerprint it knows. Chat attachments use a separate path and do not change. Size: small, 1 build task.
- **Answered 10 December: left to the agent's judgement, read as (a).** Built on the branch in `bf11fda`. Whether a bot's key should keep counting as "signed in" here is a [new question](#new-questions-for-you). No longer waiting. See [build round 8b1](#build-round-8b1-10-december).

**39. Should people who are not signed in be able to see which optional features (Lore, payments, Steam and others) your server has switched on?**
- Today: anyone on the internet can fetch the list of switched-on optional features without signing in.
- (a) No, signed-in people only. *Recommended:* the list tells strangers what extra software runs, and the app reads it only after sign-in.
- (b) Yes, keep it public.
- If you choose (a): two other open checks still reveal to anyone whether payments and Lore are switched on. Guests and bots count as signed in. Size: small, 1 build task.
- **Answered 10 December: (a).** Built on the branch: the add-on list and records (`9f574d5`), the Lore status probe (`16a2aed`) and the payment access policy (`b0b93d9`) answer 401 to a caller with no credential; the review's sweep also closed the field pilot probe and made the Steam return address answer the same whether Steam is on or off (`2edcfc5`). One choice is the agent's and waits for your confirmation: a Lore connect token also gets the Lore status. Whether "optional features" also covers replication and which add-ons are compiled in is a [new question](#new-questions-for-you-from-build-round-8b2). No longer waiting. See [build round 8b2](#build-round-8b2-11-december).

**40. The Reference Desk's welcome text, help text, posters and starting room can be read before signing in. Is that fine?** (The Reference Desk is the welcome page people see when they arrive.)
- Today: everything saved for the Reference Desk goes to anyone who asks, signed in or not.
- (a) Keep it public, with a label saying it is visible to anyone. *Recommended:* it is the front page people see on arrival, and you write its text yourself.
- (b) Members only.
- If you choose (a): the server's behaviour stays as it is. The only change is one new line in the admin editor, in English, Spanish and Thai. A poster that offers a role reveals that role's id to anyone. Size: small, 1 build task.

**41. The Welcome board (the reception page that lists rooms) lists rooms that need a role. Should it show their names and descriptions to everyone, even people without the role?**
- Today: every signed-in account, guests and bots included, sees the name and description of every role-locked room, except staff-only rooms.
- (a) List only rooms whose role members can pick for themselves. *Recommended:* the board stays useful for picking roles, while rooms behind staff-given roles stay hidden.
- (b) Hide role-locked rooms from people without the role.
- (c) Keep listing every room to everyone.
- If you choose (a): guests and bots still see rooms behind a role that members can pick themselves. Role names and descriptions are still listed. Size: small, 1 build task.

### Hosting and backups

**42. After you restore an older backup, should everyone be signed out, so that bans and sign-outs made since the backup stay in effect?**
- Today: a restore brings back the old signing key (the server's secret that makes sign-ins valid), so sign-ins that were cancelled after the backup work again.
- (a) Yes, sign everyone out after a restore. *Recommended:* otherwise restoring a backup quietly undoes bans and sign-outs.
- (b) No, keep sign-ins as they were in the backup.
- If you choose (a): everyone, you included, signs in again with their password. This does not bring back bans made after the backup. Someone banned since then can sign in again until you ban them again, and the restore screen will say so. If your signing key comes from a server setting rather than the data folder, the tool cannot change it and warns you to change it yourself. Size: medium, 2 build tasks (one shared with question 43).
- Needs your devices: the restore check is done in your desktop app.
- **Answered 10 December: (a).** Built on the branch in `e9c6e71` (the command-line restore), `45a96cd` (a new `rotate-signing-key` command for a backup restored by copying files) and `9a5e52f` (the desktop app's restore), repaired in `3b91362`, `c89f490`, `5b266e6` and `4922d76`. Two differences from the text above. First, the tool does not only warn when your key comes from a server setting: since `4922d76` every such restore leaves a marker, and the first start signs everyone out whatever the key source; the warning remains because whoever holds that setting can still make new sign-ins. Second, the sign-out also ends Lore connect tokens (`wabi-sync` logins) made before the restore; whether you want that is a [new question](#new-questions-for-you-from-build-round-8c3). A backup restored by copying files keeps every old sign-in until the new command is run, and restoring an inactive live checkpoint keeps its key (it cannot start as a server). Build round 8c5 corrected the restore guide (`b868f94`): its build steps work in a fresh checkout, and step 7 has a rootless Podman line. Nobody has tried it in the real desktop app, under Docker, with Podman or on a real server. No longer waiting. See [build round 8c3](#build-round-8c3-11-december) and [build round 8c5](#build-round-8c5-12-december).

**43. Should the experimental backup copy server receive the key that lets it sign in as anyone?** (The backup copy is an experimental standby server that receives copies of your data. Switching over to it is experimental: it has been tried only in disposable test runs and is not a production recovery path.)
- Today: the copy receives the signing key and other secrets, unencrypted, so whoever holds the copy can sign in as anyone.
- (a) Keep the key out; you set it by hand if you ever switch over. *Recommended:* switching over to the copy is experimental and not a production recovery path. Until it is, the copy does not need a key that lets it sign in as anyone.
- (b) Copy it, trusting the copy like the main server.
- If you choose (a): switching over takes one more manual step. A copy made before this change still holds the key, so delete it there by hand, and consider changing the main server's key. Upgrade the main server and the copy together. The copy still receives other private files. Size: medium, 2 build tasks.
- **Answered 10 December: left to the agent's judgement, read as (a).** Built on the branch in `2caa109`, with the docs corrected in `8c12489`: the lane never sends the key, and the copy refuses it. A passive restore holds no key, and switching over refuses until you copy it by hand. The copy still receives other secrets (the web-push private key, helper-node secrets and pairing tokens) and private records. With mixed versions, the main server stops copying both those files and new uploads to the copy, and only logs a warning. No longer waiting. See [build round 8c3](#build-round-8c3-11-december).

**44. The emergency console commands trust any request that comes from the server machine itself. Should they get their own local-only door that a web proxy can never reach?** (A web proxy is a program that passes internet traffic on to your server.)
- Today: a web proxy on the same machine that does not add a forwarding header (such as X-Forwarded-For) looks like the console, so only the operator secret (a password set in the server's settings) protects these commands.
- (a) Yes, give them their own door. *Recommended:* it closes the hole for good, and you change how you run console commands only once.
- (b) No, keep today's setup and the proxy warning.
- If you choose (a): you set one new setting, a local port number for the console. Until you set it, the emergency commands are off. If the server runs in a Docker container, you run the commands inside the container. Size: large, 2 build tasks (one medium, one large).
- Needs your devices: you change how you run console commands on your own server.
- **Answered 10 December: left to the agent's judgement, read as (a).** Built on the branch in `9d88280`, `228707a` and `88d8118`, repaired in `f962f5d` and `c9b9826`. One difference from the text above: the port has a default, 3091, so the door opens as soon as the operator secret is set, without a second setting; if it cannot open, the server refuses to start and names the port. The main port now answers 403 to every console command. Build round 8c5 changed the door again (`86b6f82`, `173a5ad`, `e849838`, `845ed6a`, `47bc989`, docs `1fcedd2`, repaired in `77cea49`, `94360bb`, `65e043f` and `05f76c7`): the door has no rate limit, so a local program can no longer make the right secret wait, and only a long random secret protects it; a short, example or unsendable secret still opens the door but is warned about at start (in the log and on stderr) and in every status reply, which is the recommended side of question T2, and you chose it on 12 December; its commands get a fixed 30 seconds; its refusals say what was wrong; and the main port's 403 names no port. Your own steps (restart, check the log line, run status on port 3091, check the 403 through your public address) are not done. No longer waiting for your answer. See [build round 8c3](#build-round-8c3-11-december).

### Other

**45. Should the desktop app's private-access tunnel accept connections only from the Wabi app itself?** You would test it on your own computer. (The tunnel is the desktop app's way to reach a private server.)
- Today: the tunnel passes on traffic from any program on that computer to the private server. That includes a web page using a trick.
- (a) Yes, lock it to the app; I will test it. *Recommended:* the private-access key should decide who reaches the server, and a web page should not borrow it.
- (b) Leave it as it is.
- If you choose (a): web pages can no longer borrow the tunnel. A harmful program already running on your computer could still get through. Size: small, 1 build task.
- Needs your devices: test on each desktop system you use (Windows, macOS, Linux).
- **Answered 10 December: (a), closed by default, with a switch on your own computer to open it.** The first part is built on the branch in `6caae2d`: the forwarder refuses, before it reaches the server, any request not addressed to its own local address and port, and any request from another web page's origin. Not built yet: the per-connection key that only the app holds, and the switch. Until then a web page can still send simple requests without an origin, and cannot read the answers. Nobody has tried it on a real desktop. No longer waiting for your answer. See [build round 8b2](#build-round-8b2-11-december).

### Found last: who may send the pieces of an upload

**46. Should the route that receives a large file in pieces also check which account is sending each piece?** This question is not in the checked plan.
- Today: a large file is sent in pieces. Starting an upload needs a signed-in account, and returns an upload id and a per-upload token (a random secret for that one upload). The piece route (PUT /api/upload/resumable/chunk) does not ask who is signed in. Its only check of who is sending is that the token sent with each piece (in a request header called `x-upload-token`) matches the upload. It also takes a piece only at the next free position, and only within the size declared at the start. Finishing the upload requires the account that started it.
- What is proven: a test shows that another account cannot learn the token by resuming someone else's upload, and cannot finish that upload even when it holds the upload id and token (`another_account_cannot_continue_or_complete_my_upload_session` in `core/crates/wabi-server/tests/resumable_upload_contract.rs`).
- The gap: an account that somehow holds another account's upload id and token could add bytes to that unfinished upload. Nobody has tested whether such bytes could end up in the finished file.
- (a) The piece route also requires the signed-in account to be the one that started the upload. *Recommended:* the token then stops being the only lock.
- (b) Keep the token as the only credential, and document it as a capability token (a secret that works for whoever holds it).
- If you choose (a): this estimate comes from this section, not from the checked plan: small, 1 build task. The web app already sends the sign-in (an Authorization header) with each piece whenever it holds a sign-in token. The desktop app runs the same web app. The terminal client does not upload files. One note in the test that tries every route without a sign-in would also need updating.
- **Answered 10 December: reliability first; require the account only if no current upload can break.** The plan found that it would break uploads running today, so the route was left as it is and documented as a capability token in `caa61e9` (the plan's paragraph landed in `e84ff2c`), with a test that a wrong token is refused and stages nothing. No longer waiting. See [build round 8b2](#build-round-8b2-11-december).

### Build order if every answer is (a)

The plan for (a) has **51 build tasks**: 28 small, 20 medium and 3 large. Two of them only add tests (questions 15 and 36). One changes stored data (question 31). Question 46 would add one more small task, which is not in the plan. This was the plan for (a) before you answered, and nothing was built from it as it stands. Since your answers of 10 December the build follows a newer order, `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`; what is built so far is in the two sections on your answers after this report.

| Steps | Tasks | What | Questions |
|---|---|---|---|
| 1 to 12 | 12 | Mostly small server changes that stand alone (question 24's task is medium) | 8, 22, 6, 28, 29, 41, 38, 39, 40, 43, 24, 23 |
| 13 to 21 | 9 | Guests, assistant work and look-alike names | 3, 1, 2, 4, 33, 32, 7, 9 |
| 22 to 26 | 5 | Lore | 5, 37, 36, 34, 35 |
| 27 to 38 | 12 | Staff, safety rules, voice and private chats | 13, 14, 15, 30, 16, 17 and 18, 20, 21, 19, 25, 26, 27 |
| 39 to 43 | 5 | Password reset record and password re-entry | 10, 11 |
| 44 to 49 | 6 | Console door, restores, desktop tunnel, phone notifications (these need your devices) | 44, 42 and 43, 45, 12 |
| 50 to 51 | 2 | The stored-data change, last | 31 |

Question 43 has two tasks: one in steps 1 to 12 and one, shared with question 42, in steps 44 to 49.

Five tasks cannot be built without another one first:

- The list of existing look-alike names needs the look-alike check (question 9).
- The app screens for the password-reset notice need the server record (question 10).
- The password prompts in the app need both server changes for question 11.
- Removing your own album additions needs the stored "who added it" field (question 31).
- Closing the console commands on the main port needs the new console door first, or the commands could not be reached at all (question 44).

Many tasks change the same files. The plan lists 33 places where tasks overlap, and gives a build order for each one.

## After the report: the round of 10 December

This report was assembled at `d6d4651`, and its figures were corrected up to `1f4c802`. After that, more work was done on the same branch on 10 December, in the commits from `f198aae` to `b1ad0ef`. Then `014efec` wrote down your answers to the numbered questions in the plan (`docs/plans/2026-12-08-authorization-adjudication.md`). Nothing from those answers was built in this round; what was built later is in the sections after this one.

The same limits apply as everywhere else in this report. Everything is on the branch: not merged and not deployed. AI agents did the work and AI agents checked it. A second reading by an AI agent is not a human review, and no human security reviewer has read any of it. The tests ran in the sandbox. Nobody has looked at any changed screen in a real browser or on a real device.

Where the figures come from: the agents that did this round wrote a record of it. That record is **not** in the evidence files, and the evidence files were not updated by this round. For example, `findings.json` still marks 18 findings "unverified". Every commit and test name below was checked against the branch. Counts and verdicts come from the agents' record.

### Before the round: the private-details check passes again

The repository has a check that refuses private details, such as private network addresses, in committed files (`scripts/security/private_details_check.py`). It used to fail on `fix-results.json`. Commit `f198aae` cleaned the evidence files: it removed session paths and tool names, and replaced or allowlisted the example addresses (three kept example addresses are now allowlisted for `fix-results.json`). The check passes again, and so does `python3 -m unittest discover -s scripts/tests` (72 tests, OK, run at `014efec`).

### Second readings of the items nobody had checked

A second reading means a separate AI agent reads the claim against the code and tries to prove it wrong. The report left 18 findings from the extra hunts and 3 review problems without one. On 10 December all 21 had a second reading:

| Verdict | How many | Which |
|---|---|---|
| Real, and still open | 11 findings | 2 medium, 6 low, 3 informational (listed below) |
| Real, but already fixed on the branch | 3 findings and all 3 review problems | gap-consensus-recovery-transport#2 (`3835e8d`); gap-socketio-outside-rate-limit#4 (`eb013de`, `8fd4db6`); gap-tauri-ipc-boundary#3 (`15f5852`, `26aba18`); helper#1 (`c424480`, with the owner lock-out repaired in `1263881`); peer-core#1 (`943a3b7`, `6adacc0`); peer-core#2 (`943a3b7`) |
| Not a problem | 4 findings | gap-archive-export-restore-content#1 and #3, gap-consensus-recovery-transport#3, gap-socketio-outside-rate-limit#3 |

The 11 that are real and still open, and what holds each one back:

| Finding | In plain words | Severity | What holds it back |
|---|---|---|---|
| gap-guard-to-commit-atomicity#1 | Importing a Lore project from Git keeps the server's admission lock for all of its slow work (each step may take up to 2 minutes), so it can stall other requests. | medium | A large redesign of the Lore import. Not built. |
| gap-socketio-outside-rate-limit#1 | Live-connection traffic reaches the server before the per-address rate limit, so costly events can be repeated very fast. | medium | Rate limits were outside this audit, and nobody has chosen the limits. Your decision. |
| gap-socketio-outside-rate-limit#2 | Live-connection sessions that have not signed in yet are not limited in number, and the library closes an idle one only after its default 45 seconds. | low | Same as above. |
| gap-guard-to-commit-atomicity#4 | A bot post did not wait for a bot disable or key change happening at the same moment. | low | Fixed in this round; see the table below. |
| gap-name-canonicalisation#3 | Outgoing message webhooks name the author only by display name, with no account id or bot flag. | low | Adding ids would send internal account ids to outside web addresses. Your decision. |
| gap-name-canonicalisation#4 | Author names come from the sign-in token, which can be up to 15 minutes old, so a name just changed can be saved under the old name. | low | The fix touches every request and every live event. It was judged too wide to build now. |
| gap-archive-export-restore-content#2 | Restoring an older backup brings back old sign-ins and lifted bans, because the sign-in key is restored too. | low | Owner question 42. You answered it on 10 December (everyone is signed out after an older backup is restored). Not built. |
| gap-tauri-ipc-boundary#1 | The desktop app's private-access tunnel accepts any program on the same computer. | low | Owner question 45, still waiting for you. |
| gap-archive-export-restore-content#4 | Experimental replication sends the sign-in key and other secret files to the copy server. | informational | Owner question 43. You answered it on 10 December (the copy server does not receive the sign-in key). Not built. |
| gap-tauri-ipc-boundary#2 | Some native desktop commands, such as saving a call recording, do not check that the request comes from the app's own main page. | informational | Part of owner question 45, still waiting. |
| gap-tauri-ipc-boundary#4 | Inside the main desktop window, the separate sign-in stores for each server are not a security boundary; the page's content rules are the only control. | informational | Part of owner question 45, still waiting. |

gap-guard-to-commit-atomicity#4 counts as "real, still open" in the second reading, because the reading happened before the fix. It is the only one of the 11 that this round fixed.

### The dropped first message after connecting

**What the problem was.** When the app connects to the server's live connection, the server tells the app "connected" (a message called `40`). The Socket.IO library the server uses (socketioxide 0.16.3) sends that message **before** it runs the server's own connect step. Before this round, the server set up all of its message handlers inside that connect step. So if the app's first request, "join", arrived in that short moment, there was no handler for it and the server dropped it without a word. The app then sat connected with no channel list and no user list until a reload.

**What the second reading and the design work concluded.** A second reader confirmed the defect in the code at the branch head. Production uses a multi-threaded runtime (`#[tokio::main]` in `core/crates/wabi-server/src/main.rs`), so the bad timing can happen there. It is probably rare. There is no recorded measurement of how often it happens. The agents could not tell whether a newer version of the library changes this order. The decision was to fix it on the server, with no change needed in the app.

**A worse, older bug found on the way.** While checking the connect path, the agents found that any signed-in client could send a deliberately broken connect that left a lock held for ever. That lock guards sign-out, bans and every credential check, so all of those would freeze for the whole server. This bug is older than the audit (it dates from November). It was fixed first.

**What was built.**

- `eec5e20`: a connect that fails after sign-in is checked no longer keeps that lock. A ban or sign-out that lands in that moment still reaches the new connection, through a re-check after it is added. Repaired in `649d22f`, because removing the re-check left the first tests passing; the new test drives a real connect.
- `da03c70`: every message handler is set up before the server sends "connected". A request that arrives early is held until the connect step has finished, then answered, not dropped.
- `b1ad0ef`: the review found that a connect that fails after sign-in still left a half-made connection behind, which kept a guest counted as online. Such a connection is now removed after 5 seconds.

Tests that hold it (all in `core/crates/wabi-server/src/socketio/shared.rs`): `failed_connect_after_authorisation_does_not_hold_the_revocations_lock`, `recheck_disconnects_an_admitted_socket_whose_token_was_revoked_before_insertion`, `connect_handler_rechecks_a_socket_revoked_between_authorisation_and_insertion`, `join_sent_right_after_connected_is_handled_while_the_connect_step_is_stalled`, `connect_gate_holds_bodies_until_open_and_drops_them_when_closed`, `every_socket_event_body_waits_for_the_connect_gate` and `failed_connect_after_authorisation_does_not_leave_an_orphan_socket`.

**What is still not known.** Whether this defect caused the one timeout of `racing_answer_and_cancel_never_leave_a_signalling_link` in the earlier full run is not proven. That test passed in the full run after this round. A different test failed once in that run, inside the same test connection helper (see the test results below). Nobody has tried the new connect path with the real web app in a real browser.

### What was fixed in this round

The round sorted 127 open items from this report by what they need: 24 could be built now, 36 need your decision, 22 were judged not worth doing, 17 need a large redesign, 15 need a real device or a deployment, 8 need a change to stored data, and 5 were already fixed. 14 tasks were built: the 2 connect fixes above and 12 others. Each fix commit records a new or changed test that failed on the old code.

| What changed | Commits | Test that holds it | Left open |
|---|---|---|---|
| A post by a bot now re-checks the bot's key after its waits, and holds it until the message is saved. So once a bot disable or key change has finished, the old key can post nothing (gap-guard-to-commit-atomicity#4). | `f40b859`; repaired in `620da24` and `57a0b94` | `a_bot_post_admitted_before_disable_does_not_land_after_disable_returns` (`project_wiki_bot_contract.rs`); `bot_post_does_not_deadlock_when_rotation_queues_while_it_holds_its_credential` and `a_retention_holder_reading_the_bot_registry_does_not_deadlock_with_a_bot_post_and_a_rotation` (`dm_encryption_contract.rs`) | Nothing recorded. |
| Saving your screen layout can no longer set a profile banner or overlay address that the profile picture rules refuse (user#1). Addresses already saved that way are no longer sent to others, and are dropped on the next save. | `9c7bdc0`; repaired in `af0eaec` | `layout_save_cannot_set_profile_media_urls` and `planted_profile_media_urls_are_dropped_on_read_and_next_save` (`profile_appearance_contract.rs`) | Until the person saves again, their own profile-media settings page still shows a stored bad address to them. |
| A sign-up with an invitation no longer spends the invitation on a name that another sign-up, a guest join or a new bot takes at the same moment (part of gap-name-canonicalisation#1). | `b197c77`; repaired in `6fa96ca` | `an_invitation_is_not_spent_on_a_name_taken_while_it_waited` and `guest_joins_and_bot_creation_wait_for_an_invited_registration_to_claim_its_name` (unit tests in `core/crates/wabi-server/src/api/auth.rs`) | Renaming an existing account does not wait, so a rename at that exact moment can still spend the invitation. Accounts that already share a handle stay as they are. |
| A signed Lore download link now works only for the file revision it was signed for, or only for the latest version when signed without one (the revision part of L15). Links signed before this change stop working; they lasted at most an hour. | `8ed7a81` | `signed_download_url_binds_the_signed_revision` (`lore_credential_contract.rs`) | A link signed before "sign out everywhere" still works until it expires (at most one hour). |
| When someone stops a recording or changes what it covers, everyone who was told it started is told it stopped, so no old recording badge stays up. | `08679f4`; repaired in `c853892` | `recording_stop_and_scope_change_reach_the_audience_that_saw_it_start` and `recording_reannouncement_keeps_the_audience_told_earlier` (`realtime_security_contract.rs`) | The server still accepts a "direct call" recording scope when there is no direct call. Not tried in a real call. |
| A channel move or settings change that would put a channel inside itself, or inside one of its own sub-channels, is refused before anything is saved. | `b3d892f`; repaired in `158e929` and `9d6f712` | `channel_parent_cycles_are_refused_before_any_write`, `a_stored_parent_loop_does_not_block_unrelated_reorders` and `concurrent_opposing_parent_changes_cannot_store_a_parent_loop` (`realtime_security_contract.rs`) | A loop saved by the older code stays saved. The last of these tests failed once in the full run, because of the test connection helper; the helper was fixed (see below). Dragging channels was not tried in a real browser. |
| The media job file (`job_queue.json`), which holds call access tokens, is written readable only by the server's own account (node-secrets#6). | `1722def`; repaired in `231310b` | `persisted_job_queue_is_private` and `existing_world_readable_job_queue_is_tightened` (unit tests in `core/crates/wabi-server/src/jobs/mod.rs`) | The sandbox runs with ordinary file permissions; the run with stricter permissions, where the repaired test matters most, was not done. Other data files listed in `core/crates/wabi-server/src/instance_sidecars.rs` were noted, not checked. |
| A booster file lookup for an upload in a channel you cannot open is refused exactly like an unknown upload, so it no longer tells you the file exists (boosters#1). | `103f170` | `booster_file_lookup_refuses_inaccessible_and_unknown_uploads_alike` (`volunteer_boosters_contract.rs`) | Nothing recorded. |
| A guest's upload, a guest's branding upload, and a branding upload by a member or a bot are refused as "forbidden" (403) before the file is read, instead of "server error" (500). The refusal text no longer mentions branding. | `5b65d09`; repaired in `6220b22` | `branding_upload_refuses_a_non_admin_before_reading_the_body` and `member_refusal_on_simple_upload_does_not_name_branding` (`emoji_upload_contract.rs`); `guest_resumable_init_is_forbidden` and `branding_upload_is_admin_only` (`resumable_upload_contract.rs`) | Five member screens still post to this admin-only upload and fail for members. Your decision; see the uploads row under "Known gaps that are not fixed". |
| The member menu no longer offers to make a bot a Moderator or Admin, which the server always refuses. Bots keep the Lore roles. | `4acda1e`; repaired in `f6a4374` | "the owner is offered no moderator or admin role for a bot" and "a developer bot can have that role removed or be reset to member" (`frontend/src/lib/components/userListHelpers.rank.test.ts`) | Not seen in a real browser. |
| Starting a DM is no longer abandoned because of an error about a different DM, and it no longer opens the wrong DM when another DM started at the same time has an id that merely contains this one (for example user-12 and user-123). | `64a1221`; repaired in `a5940ee` | "a failed delete of another DM does not abandon the pending create" and "a dm-created for a DM whose id only contains the target as a substring is ignored" (`frontend/src/lib/dmEntry.test.ts`) | Not seen in a real browser. |
| When the server refuses a new forum thread, reply or vote, the forum shows the server's reason (for example "You are muted in this channel") instead of "Forbidden". | `a9e0281`; repaired in `1b873b7` | "a refused new thread, reply or vote shows the server reason" (`frontend/src/lib/forumStore.delete.test.ts`); "ForumComposer shows a string refusal instead of not_confirmed" (`frontend/src/lib/forumSurfaceCss.test.ts`, which reads the screen's source code and does not draw it) | Not seen in a real browser. |

### The independent review of this round

As in earlier rounds, separate AI reviewers read the round's commits without the fixers' notes. They reported 18 problems. A second reader confirmed 16. The record does not list the other 2, and lists none as uncertain. Of the 16:

- **1 high: a new fault a fix had added.** The first bot-post fix (`f40b859`) could hang three parts of the server waiting on each other: the bot post, a bot key change, and any request that reads the bot list while holding the lock that guards how long messages are kept. Repaired in `620da24`, which takes the locks in the other order.
- **6 fixes that were not complete.** The old connect bug still left a half-made connection behind (repaired in `b1ad0ef`). Profile addresses saved through the old hole stayed saved (`af0eaec`). Guest joins and new bots could still spend an invitation (`6fa96ca`). Two channel moves sent at once could still save a loop (`9d6f712`). Starting a DM still matched the wrong DM in one case (`a5940ee`). And the forum's new-thread and reply screens still threw the server's reason away (`1b873b7`).
- **6 tests that did not prove what they claimed.** Removing the connect re-check left the tests passing (`649d22f`). Two bot tests ordered their steps with fixed 200-millisecond pauses (`620da24`, `57a0b94`). The recording test never reached the code that merges a repeated announcement (`c853892`). The job-file test would pass on the old code under strict file permissions (`231310b`). The bot menu test checked a state the server never sends (`f6a4374`).
- **1 fix that blocked a normal use.** A loop already saved by the older code made every later sidebar reorder in that section fail, with an error blaming the admin (`158e929`).
- **2 about wording.** The report still listed the 500 upload refusals as open, and members using the gallery, albums, screenshots or maps were told "Only admins can upload branding assets". Both were repaired in `6220b22`.

All 12 repair tasks were recorded as fixed. Like most repairs in earlier rounds, these repairs were not reviewed again.

### Repeat runs and the full test run

**Repeat run.** The new tests were run several times in a row to catch tests that pass or fail by chance. No test changed result, and none failed every time. Three places were noted as timing risks; the record does not name them.

**Full run.** After the repairs, the whole `wabi-server` test suite ran once in the sandbox: **1443 passed, 13 failed, 12 skipped on purpose**. Twelve failures are the usual sandbox-only list. `racing_answer_and_cancel_never_leave_a_signalling_link`, which timed out once before, passed. One new failure is not on the sandbox list:

- `realtime_security_contract::concurrent_opposing_parent_changes_cannot_store_a_parent_loop`, added in `9d6f712`. It failed while connecting, inside the shared test connection helper, before any channel move was sent. Run alone 9 more times, it failed once (at a different line) and passed 8 times. So it failed by chance. The channel-loop check itself was never reached in the failing run.

**The cause of that failure.** Two AI agents found it separately from the raw replies the test received. The fault is in the tests' connection helper, not in the server. When a live connection opens, the connection library the server uses (engineioxide) queues its first "are you there" ping (`2`) about one millisecond later. The server's "connected" answer (`40`) is made in a separate background task. So the test's next read can hold the ping alone, the ping and then "connected", "connected" and then the ping, or "connected" alone. The helper read that first reply as one message that had to be "connected". A ping alone, or a ping first, failed the check that the reply starts with `40`. "Connected" followed by the ping gave the "trailing characters" error at column 27: the "connected" message is 26 characters, and column 27 is the separator before the ping. Both reported failures were reproduced. In every bad reply captured, the extra message was the ping; no chat or app message appeared. It is the same race that `5b92f54` had fixed in another test file's helper. The web client and the terminal client split such replies into separate messages and answer pings themselves, so they are not affected. Measured on the code just before the fix (`199dd87`), the test failed 5 of 40 runs alone and 13 of 25 runs with four other busy programs loading the processor. The race was already there before the round (`f198aae`): a loop of 400 connects per run showed all three bad shapes there too. The round's connect change (`da03c70`) makes each connect about 0.1 milliseconds slower in a test build, but it did not measurably change how often the ping comes first. The test only looked newly flaky because it is new and connects twice. The earlier guess that it was linked to `b1ad0ef` was wrong: that change touches only connects that fail.

**What was changed.** Only test code; nothing under `src/` and no stored record. `36435a1` added a shared test file, `tests/fixtures/socket_connect.rs`, that reads each reply message by message. It answers pings, keeps app messages, and returns the first "connected" (`40`) or "refused" (`44`) message. It fails on two answers in one reply and on any other message. The connect helpers in `realtime_security_contract.rs`, `whiteboard_policy_security_contract.rs`, `helper_resource_security_contract.rs`, `admin_role_contract.rs`, `dm_encryption_contract.rs`, `message_delivery_contract.rs`, `profile_appearance_contract.rs` and `staff_peer_actions_contract.rs` now use it. An AI reviewer warned that the helper's limit of 20 reads could let a late "connected" answer pass. `1ca43db` repaired that: the whole wait is now capped at 5 seconds, so a connect that stalls still fails. The same commit moved `channel_access_contract.rs` onto the shared reader and made `install_from_nothing_contract.rs` fail at once on a refusal instead of after 30 seconds. Every check is as strict as before: an accepted sign-in still needs `40`, a refusal still needs `44` and the same text. No retry and no pause were added. Two new tests check the reader: `connect_poll_is_read_packet_by_packet_in_any_order` (the captured replies, refusals with the ping before or after, app messages around "connected", and bad messages) and `a_stalled_connect_answer_fails_at_the_deadline`. The old helper code, run by hand on the same replies in a temporary test that was not kept, failed on 5 of 7.

**How it was proven.** At `1ca43db` the test ran 60 times alone and 30 times with the same load: all 90 passed. It also passed in 3 runs of its whole file. The 8 changed test files each passed 3 full runs. If the rate measured before the fix still held, 60 clean runs alone would happen by luck about 3 times in 10,000 ((7/8)^60), and 30 clean runs under load about 3 times in 10 billion ((12/25)^30). Even at a true rate as low as 1 in 30, 93 clean runs would happen by luck only about 4% of the time. `channel_access_contract.rs` ran 15 times under load: each time 75 passed and 1 failed, always `failed_retention_write_preserves_policy_and_rolls_back_new_channel`, which is on the sandbox-only list (it needs a non-root user). `install_from_nothing_contract.rs` ran once and passed.

**The full run after the fix.** At `7fe6412`, the whole `wabi-server` suite ran once: **1446 passed, 12 failed, 12 skipped on purpose**. All 12 failures are on the sandbox-only list. `concurrent_opposing_parent_changes_cannot_store_a_parent_loop` passed. The passed count rose by 3: this test, and most likely the two reader tests added with the fix; nobody matched them one by one.

**Fixed later.** The helper inside the server's own unit tests (`core/crates/wabi-server/src/socketio/shared.rs`) used to read the first reply as one message. The fix above left it alone, because that fix was kept to test files outside `src/`. `b2812b7` made it read the connect answer packet by packet: it splits each reply on U+001E, answers every ping, keeps events and stops waiting after 5 seconds in total. It also added the reader test `connect_answer_is_read_from_any_packet_of_a_poll`. In build round 8b2 the copied reader was removed: the server's unit tests now include `tests/fixtures/socket_connect.rs` itself (from `src/lib.rs`, test builds only) and use its `read_connect_batch` and `within_connect_deadline`. After that change, `cargo test -p wabi-server --features addons --lib socket_event_admission_tests` ran 3 times in the sandbox: 22 passed each time. The earlier runs reported for `b2812b7` were not re-run independently. The new test code's formatting was not machine-checked (`rustfmt` is not installed for the pinned toolchain). Found on the way, and not part of this failure: a connection that has said "connected" but has not yet sent `join` already receives the server-wide notices (for example ban lists, emoji lists and channel reorders), though not any one account's or channel's messages. One AI reader judged that intended, the other could not tell. No document says either way.

### What was dropped or left, and why

- **Showing everyone's current name instead of the name in their sign-in token** (gap-name-canonicalisation#4): it would change the name on every request and every live event, call names and saved comment authors. Judged too wide for this round.
- **A Lore link tied to the sign-in session**: it would put session ids into download links, which proxies write to their logs. Its revision part was built (`8ed7a81`).
- **Re-checking a mute or timeout just before a chat message is saved**: the agents found that mutes and timeouts do not take the channel lock, so a re-check there would only move the gap, not close it.
- **A test for a voice mute placed by a previous owner**: the code sees a previous owner as any other non-owner, so the test would prove nothing new.
- **Two test tasks were merged into the upload fix** (`5b65d09`): the early admin check on branding uploads, and a branding upload by a bot.
- **Seven more items over the round's limit of 12 tasks**, left in the backlog: tests for a wrong upload token, guest file conversion and the other staff pages behind the guest check; a Lore promote that checks a revoked upload before a name clash; recording which admin lifted a payment block (it changes a storage method; the stored record layout stays the same); a Lore test for a bot whose stored role is Moderator; a test of renaming to the reserved bot name over the live connection; tests for refused storage deletes; and making the fence test's labels match the real checks.

Things the fixers noted and left: the new orphan-connection test waits about 5 seconds in real time, and no test covers the guest online count on its own (`b1ad0ef`). The frontend type check still fails only on the missing `xlsx` library, and some frontend resumable-upload tests fail in the sandbox with or without the forum change (`1b873b7`).

## After the report: the owner's answers to questions 28, 27 and 29 (10 December)

On 10 December you answered the numbered questions (written down in the plan, `docs/plans/2026-12-08-authorization-adjudication.md`). Questions 28, 27 and 29 were built first, in commits `ba29587` to `99d2eb1`. Everything is on the branch: not merged and not deployed. AI agents did the work and AI second readers checked it; no human security reviewer has read it. The tests ran in the sandbox. **Nobody has tried any of this in a real browser or on a second device.**

### What you decided

- **28.** "Absolutely hide private calls they are PRIVATE." Read as: private calls are hidden from staff outside them, and only their members end them. You raised a "stop all calls" button and doubted it; it was not built.
- **29.** Read as: your bot settings do not show the names of the private chats a bot is in, only how many.
- **27.** "If it's on the server it's fair game. But if it's a p2p hell no they shouldn't be able to see it." Read as: you may remove a file stored on the server inside a private chat you are not in, after a confirm that names the chat, with a log entry; staff in the app must not be able to see a direct person-to-person transfer.

### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| The media room list no longer shows the room of a DM or group to anyone outside that chat, you included. If membership cannot be checked, the list answers 503, never a partial list. | `ba29587` | `private_chat_media_rooms_are_left_out_of_the_room_list`, `private_chat_media_room_list_fails_closed` (`helper_resource_security_contract.rs`) |
| Reading a private chat's media room or its connection address, and placing or moving it on a helper node, answers 404 "room not found" to anyone outside the chat, the same as an unknown room id. | `0c53eb4`, `f7ca5ca` (both repairs, see below) | `private_chat_media_rooms_cannot_be_placed_or_moved_by_staff_outside_them`; `media_room_and_endpoint_reads_require_current_channel_membership`, changed from 403 to 404 for the same three refused callers |
| A private chat's media room is closed only from inside the chat: by either person in a DM, or by the group's owner in a group. Server rank gives nothing there; anyone outside gets 404. | `5978a50` | `private_chat_media_rooms_are_closed_from_inside_the_chat_only` |
| The media room of a DM or group closes by itself after 5 minutes without anybody in that chat's call. Built later, on 23 December, on the audit branch only; not live, and no app screen makes these rooms today. | `d662ec6` | `private_chat_media_rooms_close_after_the_call_stays_empty` and others (`private_media_room_contract.rs`) |
| Staff outside a DM or group no longer see, cancel or requeue the helper jobs of its media room, and the failed-jobs list no longer shows them its chat id. | `c07043d` | `media_jobs_of_private_chats_are_hidden_from_staff_outside_them` |
| Tests pin that you and an admin outside a DM or group get nothing from its saved-call routes, the call WebSocket or the live call events. No server change was needed for that. After repair, staff outside a private call get the same 404 "Call session not found" as for a call key never used, so they cannot learn whether two people ever called each other. | `5fe9989`; repaired in `476ae6d` | `private_call_routes_refuse_the_owner_and_admins_outside_the_chat` (`call_state_contract.rs`), `group_call_events_never_reach_staff_outside_the_group` (`channel_access_contract.rs`) |
| To remove another person's file from a DM or group you are not in, the server first answers 409 with the chat's name; the removal goes ahead only when the request is sent again with that chat's id. A line naming you, the file and the chat id is written to `private_file_removals.jsonl` in the data folder first; if it cannot be written, nothing is removed. | `655da31` | `owner_removes_a_private_chat_file_only_after_confirming_that_chat`, `owner_private_chat_removal_is_refused_when_it_cannot_be_logged` (`admin_rank_contract.rs`) |
| Admin > Storage asks you to confirm, by the chat's name, before a private-chat file is revoked or deleted. Cancelling removes nothing. New text in English, Spanish and Thai. | `1e714e2` | `frontend/src/lib/adminRankAffordances.test.ts` (unit tests; the screen was not drawn) |
| A test pins that a direct transfer offer reaches only its recipient and is not stored. The docs no longer say a transfer never reaches the server. | `85110c6`; repaired in `cc6161b` | `direct_transfer_offers_reach_only_the_recipient_not_staff` (`realtime_security_contract.rs`) |
| Your bot channel list names only ordinary channels and gives the bot's DMs and groups as one number. | `3f0a147` | `bot_channel_list_counts_private_chats_without_naming_them` (`project_wiki_bot_contract.rs`) |
| The other bot settings routes (granting a channel, granting a project, allowing unprompted posts) answer a DM id that does not exist exactly like one that does, so they no longer tell you whether two people have a DM. | `99d2eb1` | `bot_settings_answer_a_missing_dm_like_an_existing_one` |

Each production change has a test that was seen failing on the old code. The tests that only pin current behaviour were checked by a temporary change to the server that let the data leak; the test then failed, and the change was undone and never committed.

One build task was blocked at first: answering 404 instead of 403 on the room read routes meant changing an existing test's expectations, and the agent stopped rather than do that on its own. The repair round made that change (`f7ca5ca`), citing your answer 28. In `476ae6d`, two more existing tests (`private_call_rest_rejects_nonmembers_and_preserves_authoritative_state`, and the removed member joining a group call in the `group_revocation` fixture) changed from 403 to 404 the same way. In all three the same callers are still refused; only the answer now matches "does not exist". No stored record, event or projection changed.

### What review found, and what was repaired

Independent AI reviewers read the commits. Nine problems reached the repair step, each confirmed by a second AI reader:

- **Placing or moving a private chat's media room** still worked by rank alone: an admin outside the chat could place it, you could move a live one, and the answer showed the chat id. A plan record wrongly listed this as built. Repaired in `0c53eb4`, which also removed that false entry from `round8-build-order.json`.
- **Reading a private room** answered 403 to an outsider but 404 for an unknown id, so the two could be told apart, and a sentence in the plan claimed more than was true. Repaired in `f7ca5ca`; the sentence is now true.
- **Saved calls** answered 404 for a call key never used and 403 for one that exists. Direct-call keys are built from the two account numbers, so you or an admin could learn whether any two people had ever called each other (reported twice, once by the sweep). Repaired in `476ae6d`. The reviewers also suspected the live call event "call-initiate" told a real group from an unknown one; the repair found both already get the same refusal, and the test now pins that.
- **The call tests** did not cover a direct call between two people. Extended in `476ae6d`.
- **The transfer test** could not see the event log, which is encrypted at rest, so a later change that stored the offer there would have passed. Repaired in `cc6161b`: the test now decodes every stored event. A temporary change that stored the file name as an event passed the old test and failed the new one.
- **The transfer docs** said "encrypted" without saying that the keys are agreed through the server's own signaling. Repaired in `cc6161b`: the docs now say this protects against onlookers on the network, not against a server operator who deliberately alters the offer, and that it is not independently verified operator-blind encryption.
- **The bot settings routes** answered 404 for a missing DM and 400 for an existing one, which told you who has a DM with whom. Repaired in `99d2eb1`.

All 5 repair tasks were recorded as fixed. As in earlier rounds, the repairs were not reviewed again.

### Test results

- New and changed tests, 3 runs each, no change of result: `helper_resource_security_contract` 18 passed; `authz_default_deny_contract` 1; `call_state_contract` 11; `admin_rank_contract` 5; `realtime_security_contract` 75; `project_wiki_bot_contract` 18; `channel_access_contract` 76 passed and 1 failed each time (`failed_retention_write_preserves_policy_and_rolls_back_new_channel`, on the sandbox-only list).
- Full `wabi-server` run at `99d2eb1`: **1458 passed, 12 failed, 12 skipped on purpose**. All 12 failures are on the sandbox-only list. The run before had 1446 passed and the same 12 failures.
- Frontend: `bun test --isolate src/lib` 3663 passed, 3 skipped, 1 failed and 1 error, both from the missing `xlsx` library in the sandbox, the same in 3 runs. `bun run check`: only the 4 known `xlsx` errors. The locale check passes.
- `python3 -m unittest discover -s scripts/tests`: OK.

Not tested: a guest or bot inside a private chat closing its media room; closing the room of a deleted chat; the 503 answers when a membership lookup fails during close and in the jobs list. Formatting of some new server code was checked by hand only (`rustfmt` is not installed for the pinned toolchain).

### What is still visible or possible, and to whom

- **Members of a DM or group** see and act on its calls and media room as before. In a group you joined but did not create, you can no longer close its media room.
- **You and admins, in the app:** the node page still shows how many media rooms each helper node carries, private ones included, as numbers only. A server-wide ban still removes that person from a private call. Admins still see the names and chat ids of files uploaded to DMs and groups in Admin > Storage, and the uploads list can be filtered by a DM's id to check whether files exist there; they cannot remove those files. (Changed later, after your fifth reply: since build round 8c1, an admin outside the chat no longer sees those files there, and the filter answers for a hidden chat as for an unknown id; see [build round 8c1](#build-round-8c1-11-december).) You can remove them after the confirm. The 409 shows you the chat's name, for a DM both people's names, even if you then cancel, and the cancel is not logged. The confirm covers files uploaded to that chat; a file uploaded elsewhere and then linked in a DM is not caught.
- **Bots:** you receive a bot's key when you create it and each time you rotate it; with it you can act as the bot and see the names and messages of every DM and group it is in. That cannot be hidden from the key holder. The bot's audit log (owner-only, no screen) names no private chat unless the owner sets `bot_activity_log` to keep the ids (built, on branch `claude/bold-pasteur-gfch5s`, not in `main`); the log file on the server keeps them either way, and a DM's id shows both people's account numbers. No screen calls the bot channel list.
- **Direct transfers:** the file goes person to person, or through a TURN relay if one is set up, encrypted, with the caveat above about keys agreed through the server. The offer (file name, size, the sender's account and name, and connection details with both people's network addresses) passes through the server, goes only to the recipient's connection and is not stored. No screen or route shows it to you or staff. Nothing about a transfer is logged at the default level; with `RUST_LOG=trace` the WebSocket library writes every message, offers included, to the daily log file.
- **Whoever runs the machine** can still see private-call traces outside the app: `media_rooms.json` and `job_queue.json` hold chat ids, saved call records are in the database, and the server log names call rooms by both account numbers at the normal level. Helper machines receive the chat id in the jobs they run. `private_file_removals.jsonl` sits outside the database and can be read or edited there; a line records an attempt, not proof the removal finished.
- **Small leftovers:** creating a call with an arbitrary session id that matches an existing private call answers 404 instead of creating it, so the sender learns that id is taken. Ordinary voice-channel call sessions still answer 404 when missing and 403 to outsiders when they exist; those are not private chats.

### Not built, and new questions

Not built: a "stop all calls" button; dropping private rooms from the node page's counts (they name nothing, and staff need them to see load); a bot settings page; a screen for reading `private_file_removals.jsonl`; a relationship check on direct file offers (question 25).

New questions for you, also listed in the plan:

- Should Admin > Storage show admins only "a file in a private chat" for files in DMs and groups they are not in, or keep names and chat ids as now?
- Should the bot's audit log mask the ids of DMs and groups, or keep them?
- In a group, who may close the group's media room: only the group's owner (as built), or any member? **Answered 10 December: "a + all leave".** Only the owner closes it by hand, and it also closes by itself once everybody has left the call (built on 23 December, see the table above).

The Spanish and Thai text of the new confirm needs a native speaker's check. Before deploying, try in a real browser: revoke a group file and cancel (it stays), accept (it shows Revoked), then delete a DM file (both dialogs show), and check that the log file gains one line per accepted removal.

## After the report: building the rest of the owner's answers

Your other answers are built in rounds, in the order in `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`. Each round gets a subsection here. The same limits apply as everywhere else in this report. Everything is on the branch: not merged and not deployed. AI agents did the work and AI second readers checked it; no human security reviewer has read it. The tests ran in the sandbox.

### Build round 8b1 (10 December)

Commits `c60fe40` to `8787575`. This is 11 of the 22 tasks of the build order's round 8b, "plain refusals". **Nobody has tried any of this in a real browser, on a phone or on a second device.**

#### What you decided

Your answers as the plan records them (`docs/plans/2026-12-08-authorization-adjudication.md`):

- **38.** Left to the agent's judgement: a file's fingerprint address serves signed-in people and helper machines only.
- **18.** A staff member cannot open a report about their own message: they do not see who reported them and cannot close it. The agent's choice where your words left room: a fixed rule, and they see nothing of such a report.
- **20.** A server-muted person can send nothing: microphone, screen share and camera.
- **11.** Making an admin, and creating, renewing or giving channels to a bot, asks for the password again.
- **8.** Helper machines and their addresses are shown to registered members only, not guests or bots. The agent's choice: guests still receive the relay addresses they need to join a voice channel.
- **22.** Left to the agent's judgement: bots get no relay password, and its life drops to about two hours. The agent's choice: bots stop receiving one now, and the shorter life waits, because proving that a long call survives needs a real relay server.
- **6.** Guest votes on forum posts are blocked.
- **4.** Registered members only: guests cannot start, pause, cancel or take over a project assistant's work.

One task does not come from your questions. A check of what the server pushes to people (`docs/audits/evidence/2026-12-authz/results/broadcast-check.json`, item bc#5) found that a private message whose recipients had all been filtered out could go to every connected socket. The build order's note for it: "a private message must never fall back to everyone".

#### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| A private message, or a "DM deleted" notice, whose list of recipients ends up empty is now sent to nobody. The live-connection library sends a message with an empty recipient list to every connected socket, so before this a DM whose recipients had all been filtered out by a ban at that moment could reach everyone. Every other place that builds a recipient list from data was read; each already checks for an empty list or always includes the sender. | `c60fe40` | `an_empty_recipient_room_list_reaches_no_socket` (`realtime_security_contract.rs`) |
| **38.** File download and file details by fingerprint (`GET` and `HEAD /api/blobs/{hash}`, `GET /api/blobs/{hash}/meta`) answer 401, before the fingerprint is looked up, unless the caller has an account credential or is a paired helper machine with the blob-cache ability that sends its node id and secret (`x-wabi-node-id`, `x-wabi-node-secret`). A guest login and a bot's key count as account credentials. A revoked helper, a helper without that ability and a wrong secret are refused. The helper's copy job now sends its node id and secret. | `bf11fda`; status documents corrected in `8aab05b` | `blob_bytes_and_meta_refuse_a_caller_with_no_credential` and `blob_bytes_and_meta_serve_an_account_and_a_blob_cache_helper` (unit tests in `src/api/blobs.rs`); `blob_mirror_job_sends_the_node_credential_and_mirrors_the_blob` (`src/helper_client.rs`); the fence test, whose waiting list lost both routes |
| **18.** A report or safety flag about a staff member's own message is left out of that staff member's report list. Changing its status or commenting on it answers 403 "A report about your own message is handled by someone else", and nothing is written. Acting on such a case was already refused. You are exempt: you still see and handle reports about your own messages. | `b11b269`; repaired in `861a172` | `a_reported_staff_member_cannot_open_the_report_about_them`, `a_staff_member_cannot_handle_or_comment_on_a_report_about_them` and `a_report_from_a_dm_does_not_reach_the_staff_member_it_is_about` (`server_center_rank_contract.rs`) |
| **20.** In a voice room, a server-muted member who starts a browser-to-browser screen share gets the error "You are muted in this voice room, so you cannot share your screen here" and no list of viewers, and nobody is told that a share started. Their share offer to another member is dropped, with a warning in the server log. If the mute cannot be read, both are refused too. Answering someone else's share, and stopping one's own, still work. | `0b8f9bc` | `server_muted_member_cannot_start_a_peer_screen_share_in_a_voice_room` (`realtime_security_contract.rs`) |
| **11.** Making an admin over the live connection needs a password proof (a step-up token): the caller's own, not revoked, and made at most 120 seconds earlier. Without one the server answers `assign-role-error` with `stepupRequired: true` and writes nothing. Moderator and member changes need none. | `f85e8ff`; a sentence in `docs/SECURITY-MODEL.md` corrected in `b196e9c` | `making_an_admin_needs_a_recent_owner_step_up` (`admin_role_contract.rs`) |
| **11.** Creating a bot, renewing its key, and giving it a channel or a Project need your own password proof in the `X-Stepup-Token` header, made at most 120 seconds earlier. Someone who is not the owner still gets 403 first. A missing proof, someone else's, a plain sign-in token, a revoked proof or an older one answers 401 and changes nothing. Removing a channel, disabling a bot, allowing unprompted posts and the read routes need none. | `3b6b648` | `bot_keys_and_grants_need_the_owner_password_step_up` (`project_wiki_bot_contract.rs`) |
| **11.** The web app asks for your password before it makes someone an admin (Admin > Users, the member list, a member's popout) and before it connects an AI app to a Project. A wrong password or a cancel sends nothing, and nothing is queued for later. The AI connection screen renews your sign-in first, so a sign-in that has run out is reported as "sign in again", not as a wrong password. New text in English, Spanish and Thai. | `ae62535`; repaired in `146706a` | `frontend/src/lib/serverRoleCommands.test.ts`, `confirm.test.ts` and `projectAIConnectionSetup.test.ts` (unit tests; the three role screens were not drawn); `frontend/scripts/project-ai-connection-browser-smoke.mjs` (a scripted Chrome run in the sandbox against stand-in server answers, not a real server) |
| **8.** The helper list and the local-network route pass (`GET /api/lan/discover`, `GET /api/lan/route`) answer 403 "Helper machines are visible to registered members only" to a guest or a bot, before the helper list is read. | `c977ad1` | `lan_helper_list_and_route_are_for_registered_members_only` (`lan_access_contract.rs`) |
| **8, found by the round's sweep.** A bot is refused (403) on the four media room routes that carry the id and address of the helper machine a room runs on: creating a room, reading it, finding it by channel, and reading its connection address. `GET /api/media/runtime` names the LiveKit or helper machine address only to a signed-in caller that is not a bot. Callers who are not signed in, and bots, still get an answer, with the address left out. The web app now sends its sign-in with that request, so members and guests keep the address. | `8787575` | `media_runtime_names_the_livekit_helper_only_to_signed_in_people` and `media_room_routes_refuse_bots_and_keep_members_and_guests` (`media_helper_address_contract.rs`); `frontend/src/lib/mediaRuntime.auth.test.ts` |
| **22.** A bot is refused a call relay password (403 "Bot accounts do not receive call relay credentials") on all three routes that hand one out. Members and guests still get one. | `8c51bb5` | `bot_accounts_receive_no_turn_credentials_on_any_route` (`turn_configuration_contract.rs`) |
| **6.** A guest's vote on a forum post answers 403 "Guests cannot vote on forum posts", and nothing is written. | `e99b284` | `guest_forum_vote_is_refused_and_not_counted` (`forum_guest_vote_contract.rs`) |
| **4.** A guest who asks for assistant work, or tries to pause, cancel, take over or resume a run, gets 403, and nothing is written. The web screen shows guests one line in place of the request form and hides the run controls. New text in English, Spanish and Thai. | `b5a01bb` | `guests_cannot_request_or_control_assistant_runs` (`project_assistant_contract.rs`); no frontend test |

Each code change has a test that its builder saw fail on the old code, and the build records quote each failure. The two repairs that changed only documents (`8aab05b`, `b196e9c`) have no test. No stored record, event or projection changed, and no setting was added.

Existing tests and scripts that were changed, and how:

- The owner's Admin grants in `admin_role_contract.rs` now send a valid password proof. The bot create, renew and grant calls in `project_wiki_bot_contract.rs` and `account_credential_contract.rs`, and in one unit test in `src/api/auth.rs`, now send the owner's. An existing blob test now sends a sign-in. None of these changed an expected answer or an assertion.
- The fence test lost the two file routes from its waiting list, and its reason for leaving `/media/runtime` public was reworded.
- `scripts/authority-retention-smoke.mjs`, a script the automatic build checks run, now gets a password proof before it creates a bot and gives it a channel. It was run once against a fresh debug build in the sandbox and passed.
- One new test changed during repair: `a_reported_staff_member_cannot_open_the_report_about_them` first expected a cut-down view of the case and now expects the case to be absent, following the plan.

One place where the build left the task text on purpose: the admin check does not take the sign-out lock a second time. It uses the lock that the same request already holds, because a second read could hang behind a sign-out that is waiting. A sign-out therefore either lands first and refuses the grant, or waits for that one write.

#### What was blocked, held or left out

- **Blocked:** nothing. All 11 tasks are recorded as fixed.
- **Held: the life of the relay password (22).** It stays 24 hours. Shortening it needs proof on a real relay server that a long call survives, and the sandbox has none.
- **Not built yet, later tasks:** the other 11 tasks of round 8b (question 39 in three tasks, 14, 30, 35 in three tasks, 46, 45, and the connection helper inside the server's own unit tests); ending a screen share that was already running when the mute landed (20); the forum screen for guests (6); the report screen (18).
- **Left out of the empty-recipient fix.** The timing gap behind it is still there: a channel ban can land just after the sender passed the check. Its only effect now is that nobody receives that message live. The message is still saved and the sender is still told it was accepted. Closing the gap at its source means changing the order of two locks, which was not planned. The test proves the guard itself over real connections. It does not drive a real DM into that state, because that timing cannot be produced reliably in a test.
- **Not checked for real:** an updated server together with an updated blob-cache helper machine.
- **Formatting:** new server code was formatted by hand, because `rustfmt` is not installed for the pinned toolchain.

#### What review found, and what was repaired

Independent AI reviewers read each commit, and a sweep read the code afresh for other ways to the same data. Nine problems went to a second AI reader. Eight were confirmed and one was judged not a problem.

- **The status documents still said the file routes were open (38).** `docs/PROJECT_STATUS.md`, the plan and this report said four routes answered callers who are not signed in and that question 38 was not built. Corrected in `8aab05b`.
- **The first build of answer 18 still told the reported staff member too much (three problems).** It kept the case in their list with its room, its source, its reason and its status. For a report made from a DM, the room alone names the reporter, because only two people are in it. The reason is free text the reporter writes, so it could name them too. And the plan's recorded choice is that the staff member sees nothing. Repaired in `861a172`: the case is left out of their list, and a new test covers a report made from a DM.
- **A sentence in `docs/SECURITY-MODEL.md` said only the owner reaches the new admin check (11).** An admin re-affirming its own Admin role reaches it too and needs its own password proof; it gains nothing new. The sentence was corrected in `b196e9c`. The code was not changed.
- **The AI connection screen called a run-out sign-in a wrong password (11).** It never renewed the sign-in first, and it turned every 401 into "Your password was not accepted". Repaired in `146706a`: the screen renews the sign-in before it asks for the proof, and a refusal that is not about the password says "Your sign-in has expired or changed. Sign in again; no AI was connected."
- **Helper machine addresses still reached bots and callers who were not signed in (8, two problems from the sweep).** Repaired in `8787575`; it is the row marked "found by the round's sweep" above.
- **Judged not a problem (20).** A reviewer reported that a server-muted member running a modified app could attach their own sound or picture when answering someone else's screen share. The second reader agreed that the server passes such an answer on without inspecting it. It found that this media reaches only the sharer's own device, where the standard app plays nothing that arrives on an outgoing share, so nobody else in the room hears or sees it. It was left as it is. Making the sharer's side send-only, so that nothing can flow back at all, was suggested as optional hardening and not built.

The reviewers also left smaller notes that had no second reading and no repair. For answer 20: a second read of the channel inside the new check "can fail open", in the reviewer's words; the app may show its own fixed "call no longer available" message instead of the server's refusal text; and the test misses a few cases. For answer 11: the one other way a bot can come to be in a channel is the copying of members into a breakout room, which is older than this round. For the empty-recipient guard: the test proves the guard, not each place that calls it.

All 5 repair tasks were recorded as fixed. As in earlier rounds, the repairs were not reviewed again.

#### Test results

- **Repeat runs.** The 12 server test targets this round touched ran 3 times each, and no test changed result. The server's unit tests had 631 passed and 4 failed each time; the 4 are on the sandbox-only list. `realtime_security_contract` 77 passed; `admin_role_contract` 29 (1 skipped on purpose); `project_wiki_bot_contract` 19; `project_assistant_contract` 19 (1 skipped on purpose); `server_center_rank_contract` 11; `account_credential_contract` 6; `turn_configuration_contract` 6; `media_helper_address_contract` 2; `authz_default_deny_contract`, `lan_access_contract` and `forum_guest_vote_contract` 1 each.
- **Full `wabi-server` run at `8787575`: 1473 passed, 13 failed, 12 skipped on purpose.** The run before, at `99d2eb1`, had 1458 passed and 12 failed. There are 16 new tests, and all of them pass. Twelve failures are the sandbox-only list. One is not on it; see the next paragraph.
- **Frontend.** 23 frontend files changed. `bun test --isolate src/lib`: 3681 passed, 3 skipped, 1 failed and 1 error, the same in 3 runs; the failure and the error both come from the missing `xlsx` library in the sandbox. The four test files changed in this round passed (30 tests). `bun run check`: only the 4 known `xlsx` errors. The locale check passes. The desktop shell was not changed, and its tests were not run.
- `python3 -m unittest discover -s scripts/tests`: OK.

**One real failure, not fixed.** `channel_access_contract::community_voice_never_relays_p2p_call_signaling` passed in the run before. It now fails every time: in this full run and in 5 of 5 runs alone, each time with "socket transport timed out". The cause was found by reading the code, not by testing commit by commit. The test checks that the server never passes direct-call set-up messages between people in a community voice room. To know when its earlier messages have been handled, it has each sender, a server-muted member among them, send a screen-share offer and waits for that offer to arrive. Since `0b8f9bc` the server drops that offer from a server-muted member on purpose (your answer 20), so the test waits until it times out. The test never reaches its final check, so this run does not show the rule it protects being broken, and it does not show it holding either. The test was not edited in this round. It needs a different marker for the muted sender, one that answer 20 still allows.

Not run: the other packages in the workspace, the full-features build, the crash-injection tests, and anything in a browser or on a device.

#### What is still visible or possible, and to whom

- **Files by fingerprint (38).** Any signed-in account, a guest or a bot's key included, can fetch any stored file whose fingerprint it knows, with its details: the uploader's account id, the channel id, the message id and which machines store it. There is no per-room check. A paired blob-cache helper machine can read every file. A helper that has not been updated fails its copy jobs with "download failed: 401" until it is; its pairing stays valid. The helper's secret is still compared in a way that is not constant-time, and this route is one more place that uses that comparison. Chat attachments under `/uploads/` use a separate path and were not touched.
- **Reports about staff (18).** The reported staff member sees nothing of the case in their list. If they guess or remember its id, changing it or commenting on it is refused. Every other moderator and admin still sees the whole case, the reporter's name included; who handles reports is question 17, which is not built. You see everything. If the server has no owner set, nobody can close a report about an admin. The reporter still sees their own report.
- **A server-muted member in a voice room (20).** They keep their place in the room, can watch and answer other people's shares, and can stop their own. A share that connected before the mute keeps running. Deafen, timeout and listen-only are still not checked on the browser-to-browser share path (rest-socket-parity#8 stays open). A mute in a voice room does not affect direct calls outside it. The refusal text is English only, and nobody has seen it in a real browser.
- **Making admins and bots (11).** Only your browser and the server see the password proof, and for these actions it works for about two minutes. Moderator and member changes, removing a role, removing a bot's channel, disabling a bot, allowing unprompted posts, and the other admin actions listed under [open decisions](#security-relevant) still need no password. An admin named in the server configuration can re-affirm its own Admin role with its own proof. Members of a group chat can still add a bot to it, by design. Your own scripts that create, renew or grant bots get 401 until they fetch a proof from `POST /api/auth/stepup`. The app has no screen for renewing a bot's key. On the AI connection screen, if giving the Project fails after the bot was created, the new bot is disabled again straight away, as before.
- **Helper machines (8).** Registered members still get the helper list (ids, names, abilities, local network addresses) and route passes. Guests and registered members still get the address of the helper that carries a call, from `/api/media/runtime` and the media room routes. Callers who are not signed in, and bots, still see at `/api/media/runtime` whether LiveKit and the call relay are set up, but not their addresses or the relay's password (the relay's host and port since `fa4ca3e`). The relay's host and port are still known to every signed-in member and guest, to anyone who has app files built with `VITE_TURN_SERVER` set, and to whoever runs the machine. After a sign-out the app keeps the last answer of that request until the next call replaces it.
- **Call relay passwords (22).** Members and guests still get a password that lasts 24 hours. One already handed out stays valid until it runs out, also after a ban.
- **Forum votes (6).** Guests still see posts and vote counts. Votes they cast before this change stay in the score. The forum screen was not changed, so a guest who tries to vote sees the server's refusal.
- **Project assistant (4).** A guest who is a member of a project channel can still read the list of runs with their prompts, replies, checkpoints and steps, and still sees the list of computers. A guest can no longer stop a run that has gone wrong; members and admins can.
- **Whoever runs the machine** can read the stored files and `blob_registry.json`, the reports in the Server Center file, the node records and the server log. The log names the caller's account number on a refused admin grant and has a line for each refused screen-share offer; it never holds the password proof. Assistant prompts and replies are server-readable.

#### New questions for you

The sweep found four places where your words do not settle the answer. Nothing was changed for them. Each is a yes or no, and all four are also listed in the plan:

1. Is the Tailcat private-access address a "helper machine" under answer 8? Today any signed-in guest or bot can register its own device key, which is allowed at once (`POST /api/addons/tailcat/keys`), and then gets that address from `GET /api/addons/tailcat/connect`. **Answered 11 December (sixth reply, 13): registered members only. Built on the branch in build round 8c4** (`f9c7749`, `ae78dad`, `92ddd7b`, repaired in `69e3add`): both routes answer 403 to guests and bots, and their keys, older ones included, are left off the listener. No longer waiting. See [build round 8c4](#build-round-8c4-11-and-12-december).
2. Should people who are not signed in keep seeing the call relay server's host and port at `GET /api/media/runtime`? **Answered 11 December (sixth reply, 14a): no, hidden until sign-in. Built on the branch in build round 8c5** (`fa4ca3e`, docs `b256e6b`; not merged, not deployed): the route still tells everyone whether the relay is set up and whether it uses TLS, but gives the host and port only to signed-in members and guests who are not bots; the test that pinned the public answer now expects null. No longer waiting. See [build round 8c5](#build-round-8c5-12-december).
3. Answer 38 says "signed-in people and helper machines". Today a bot's key counts as signed in for file download by fingerprint. Should bots keep that?
4. The choice for 8 lets guests have the relay addresses they need to join a voice channel. Does that cover media rooms in text channels? The server lets a media room be made for any kind of channel. **Answered 11 December (sixth reply, 16): left to the agent, whose choice is yes, only in a channel the guest can open.** The code already did that; build round 8c5 pinned it with a test (`7f60476`, a banned-guest case in `88922b8`; nothing else changed). The choice can be reversed. No longer waiting. See [build round 8c5](#build-round-8c5-12-december).

Before deploying, try with real browsers and machines:

- Make a member an admin from each of the three screens. The password prompt should appear; a wrong password should change nothing; the right one should work.
- Connect an AI app to a Project against your real server, once with the right password and once with a wrong one.
- Open a Project's Assistant view as a guest.
- Share a screen in a voice room while server-muted, and read the message.
- Update the server and a blob-cache helper machine together, and look for "Mirrored blob" in the helper's log.
- If you run the experimental LiveKit build: start a call as a member and as a guest. The app now has to send its sign-in to learn the LiveKit address, and nobody has tried that for real.
- Run your own bot scripts; they need a password proof now.

The Spanish and Thai text added in this round was written by AI agents and needs a native speaker's check.

### Build round 8b2 (11 December)

Commits `5735d8c` to `2edcfc5`, interleaved with commits from other sessions that only record answers and plans. This is the other 11 tasks of the build order's round 8b, "plain refusals", and one test repair. **Nobody has tried any of this in a real browser, on a phone, on a real desktop or on a second device.**

#### What you decided

Your answers as the plan records them (`docs/plans/2026-12-08-authorization-adjudication.md`):

- **39.** Signed-in people only see which optional features are on. A guest is signed in, so a guest still sees them.
- **14.** Only moderators and above post in Announcement channels. Your later answer: members read and react, nothing else.
- **30.** A wiki page is deleted by its author or a moderator and above. The rank rule applies: staff only over an author they strictly outrank.
- **35.** Left to "standard GitHub conduct": bringing back an unlinked project, or importing over an empty one, needs Lore admin rights. The agent's choice: linking a name over an existing project needs them too.
- **45.** The tunnel answers only the Wabi app by default; a switch on the person's own computer opens it.
- **46.** Reliability first: require the uploader's account on each piece only if no current upload can break.

Two tasks do not come from a new answer: the test that answer 20's change broke, and the connection helper inside the server's own unit tests.

#### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| **39.** The add-on list and one add-on's record (`GET /api/addons`, `GET /api/addons/{id}`) answer 401 to a caller with no credential, or a bad or expired one, before any add-on is read. Any account credential still reads them: a member, a guest, an admin or a bot key. The web app renews a sign-in that has run out before it asks. The fence test's list of routes waiting for your decision is now empty. | `9f574d5` | `addon_inventory_is_read_only_with_an_account_credential` (`workspace_contract.rs`); the fence test; `frontend/src/lib/addonInventoryFreshToken.test.ts` |
| **39.** The Lore status probe (`GET /api/addons/lore/health`) answers 401 to a caller with no credential, or a made-up, expired or badly formed one, whether Lore is on, off or failing. Account sign-ins (guests included) and bot keys still get the status. **The agent's choice, waiting for your confirmation:** a Lore connect token that is not revoked, and whose holder is still in its repository, also gets it, because `wabi-sync login` and `wabi-sync status` check the server with the only credential they hold. A revoked token gets 401; a holder who has left the repository gets 403. | `16a2aed` | `lore_health_needs_an_account_credential` and `lore_health_still_answers_guests_bots_and_connect_tokens` (`lore_dependency_errors_contract.rs`); `the_reachability_probe_accepts_the_clients_own_token_and_no_other` (`wabi_sync_contract.rs`, which drives the real `wabi-sync` client) |
| **39.** The payment access policy (`GET /api/payments/access`) answers 401 to a caller with no credential or a bad one, instead of the stored policy. A member or guest sign-in still reads the policy, including the role names allowed to pay. A bot key gets 401, because this route takes only an account sign-in. The web app renews its sign-in first and, without one, does not ask and keeps payment buttons hidden. | `b0b93d9` | `payment_access_needs_an_account_credential` (`payment_access_contract.rs`); `frontend/src/lib/payments/paymentAccessFreshToken.test.ts` and a new case in `frontend/test/payment-access-store.fixture.test.ts` |
| **39, found by the round's sweep.** The field pilot probe and its session routes (`/api/field/...`) answer 401 to a caller with no credential whether the pilot is on or off; a signed-in caller gets 404 when it is off and `{"enabled":true}` when it is on. The Steam sign-in return address (`GET /api/steam/link/callback`) must stay open, because Steam sends the browser there; it now answers a caller without a live ticket the same whether Steam is on or off (400 "Missing connection ticket" or "Connection expired; start again in Wabi"), so it no longer shows a stranger whether Steam is on. | `2edcfc5` | `steam_callback_answers_an_anonymous_caller_the_same_whether_steam_is_on_or_off` (`game_profile_contract.rs`); `field_routes_require_operator_opt_in_and_consent_then_purge_reports` (`field_pilot_contract.rs`, changed to your answer); the fence test |
| **14, the message part.** In an Announcement channel only a moderator, an admin or you can send a message (REST and live connection), edit a message, start a forum thread, reply in one, edit a forum post, or promote a message to Lore. Members, guests and bots get 403 "Only moderators and above can post in announcement channels" (on the live connection, the code `announcement_staff_only`), and nothing is written. If the poster's rank cannot be read, the request is refused. The admins-on-admins switch does not change this rule. | `2d6d247`; repaired in `564a1ad` | `a_member_cannot_post_edit_or_start_threads_in_an_announcement_channel` and `a_bot_cannot_post_in_an_announcement_channel` (`announcement_posting_contract.rs`); `a_member_cannot_promote_from_an_announcement_channel` (`lore_capability_enforcement_contract.rs`); `a_bot_forum_write_in_an_announcement_channel_is_refused_while_a_rotation_waits` (unit test in `src/api/forum.rs`) |
| **30.** A wiki page can be deleted only by its author, or by a server moderator, admin or you who strictly outrank the author, outside DMs and groups; anyone else gets 403 "Only the author or a moderator of higher rank can change this content" and nothing is written. The admins-on-admins switch does not reach this. Editing stays open to every participant. | `fd06cd6`; a bot's refusal kept off the bot-list lock in `2edcfc5` | `wiki_page_deletion_is_left_to_its_author_or_higher_staff` and `in_a_group_only_the_author_deletes_a_wiki_page` (`resource_ownership_contract.rs`); `a_bot_cannot_delete_a_page_it_did_not_write` and `a_bot_refused_a_page_delete_does_not_wait_behind_a_queued_bot_rotation` (`project_wiki_bot_contract.rs`); `wiki_page_deletion_stays_strict_between_admins_with_switch_on` (`staff_peer_actions_contract.rs`) |
| **35.** Bringing back an unlinked Lore project whose files were kept needs Lore admin rights (`lore.admin`), whether by creating it again, linking a name onto it or registering a mirror over it. Creating a project on a channel with no project and no kept files still needs only commit rights. | `adba6ca` | `recreating_a_detached_repo_needs_lore_admin` (`lore_capability_enforcement_contract.rs`); a unit test of the kept-files check in the Lore add-on |
| **35.** Importing from git over a channel's existing (empty) Lore project needs Lore admin rights, before any clone. Since the repair, the add-on checks this again at the moment it would take the project over, so a project created while the import waited is not taken over either. | `5b6a6c1`; repaired in `3ed3e3c` | `importing_over_an_existing_repo_needs_lore_admin` (`lore_capability_enforcement_contract.rs`); `git_import_does_not_adopt_a_registration_the_caller_may_not_take_over` (Lore add-on unit test) |
| **35, the agent's choice.** Linking a repository name over a channel's existing Lore project needs Lore admin rights, even for the project's own creator, before any clone. | `98c95ab` | `linking_over_an_existing_repo_needs_lore_admin` (`lore_capability_enforcement_contract.rs`) |
| **45, the first part.** The desktop app's private-access forwarder answers 403 "This private tunnel only serves the Wabi app", before it reaches the server, to a request that is not addressed to exactly its own local address and port, or that carries an `Origin` other than the app's own (`null` included). A request with no `Origin` still passes. | `6caae2d` | `admission_tests` (5 tests) and `refused_requests_never_reach_the_private_server` (`src-tauri/src/tailcat_proxy.rs`) |
| **46.** No change in behaviour. The piece route keeps the per-upload token as its only credential, and the server's code now says so. The plan found that requiring the account on every piece would stop long uploads that run today: a sign-in lasts 15 minutes, its renewal can fail silently, and the app gives up on a piece after a few quick retries. | `caa61e9`; the plan's paragraph landed in `e84ff2c` | `a_chunk_with_a_wrong_upload_token_is_refused_and_stages_nothing` (`resumable_upload_contract.rs`) |
| **The test answer 20 broke.** `community_voice_never_relays_p2p_call_signaling` now has the server-muted sender use a message answer 20 still allows (answering someone else's share) as her "earlier messages were handled" marker, and checks that her own share offer is not passed on. Test only. | `5735d8c` | the test itself; it passed 10 of 10 runs |
| **The connection helper inside the server's unit tests.** It reads the "connected" answer packet by packet, and since the repair it uses the same reader file as the other tests instead of a copy. Test only. | `b2812b7`; repaired in `01cbc47` | `connect_answer_is_read_from_any_packet_of_a_poll` (`src/socketio/shared.rs`) |

Each change of behaviour has a test that its builder saw fail on the old code, and the build records quote each failure. For the two test-only tasks, the builders showed the test can fail: with the answer-20 drop switched off, the voice test fails at its new check; with the voice-room refusal switched off, it fails at its final check. The `46` test was shown failing with the token comparison removed. No stored record, event or projection changed, and no setting was added.

Existing tests that were changed, and how:

- Tests that read the add-on list, the payment policy or the field probe without a credential now send one, or now expect 401 where the old rule gave the answer to anyone: `optional_workspace_inventory_keeps_sharing_separate_from_compilation`, `addons_endpoint_lists_payments_rails`, three payment tests, and the field pilot test. Each still checks the same callers.
- The fence test lost three rows from its "public on purpose" list (the Lore probe, the payment policy, the field probe) and both rows of its waiting list. A switched-off field pilot route must now answer 401 instead of "not found". The Steam row now expects 400 instead of 404.
- One Lore test now rewrites the stored creator of a project to the committer, so that the old rank rule does not hide the gap being tested.
- The desktop forwarder's upgrade test now sends its real local address; every other check in it stays.
- The frontend fixture for the payment store mocks the sign-in renewal and waits for each request to start before changing the session.

#### What was blocked, held or left out

- **Blocked:** nothing. All 12 tasks are recorded as fixed.
- **Not built yet, later tasks:** the other writes in an Announcement channel (uploads, gallery, albums, wiki, boards, forum votes and solutions, games, shares, Lore writes), the composer note and the message menu for members there (14); the per-connection key and the open/closed switch on the person's own computer (45); ending a screen share that was already running when a mute landed (20).
- **Held for you:** requiring the uploader's account on each piece (46) is built only if you override the reliability condition.
- **Not done:** a guest in the refused set of the Announcement test (optional); the `ensureFreshAccessToken` call for the field probe in the web app (the app already sends a sign-in and treats 404 as off).

#### What review found, and what was repaired

Independent AI reviewers read each commit, and a sweep read the code afresh. Thirteen problems went to a second AI reader, and all thirteen were confirmed. None was rated high.

- **Runbooks still probed Lore and the add-on list with no credential (39).** Following them on a healthy server would now fail with 401 and look like a broken Lore. Repaired in `98e7e8e`: every such step in the agent skills sends a credential and says what 401, 403 and 404 now mean, and a test fails if a runbook probes them without one.
- **The Lore probe's connect-token choice was not in the plan (39).** Repaired in `98e7e8e`: it is written down as the agent's choice, waiting for your confirmation, with what changes if you decline. Code unchanged.
- **The status documents still called the add-on routes, the Lore probe and the payment policy public or not built (39, two problems).** Corrected in `277817a` and `bbffa51`.
- **A bot on the forum of an Announcement channel could hang the server's bot list (14).** The new rank check read the bot list a second time while the request already held it; if you rotated or disabled a bot key in between, the request and the key change would wait on each other for good, and every later bot sign-in with them. Repaired in `564a1ad`: a bot is ranked 0 from the credential it already holds, without reading the list again, and a test queues a key rotation and expects the 403 within 5 seconds.
- **The Announcement test proved less than its title (14).** It did not try a forum reply, a forum post edit or the admin rank. Repaired in `564a1ad`; no server change was needed. The builder switched each of the two checks off for a moment and saw the new assertions fail.
- **A bot deleting someone else's wiki page could hang the bot list in the same way (30, from the sweep).** New in `fd06cd6`. Repaired in `2edcfc5`: the shared "author or higher staff" check refuses a bot that is not the author before it reads anything else. That check is also used by gallery, albums and incidents. A test queues a rotation of another bot and expects the delete's 403 within 5 seconds.
- **Importing over a project could still race (35).** The check ran before the add-on's own lock, so a project created while an import waited could be taken over without Lore admin rights. Repaired in `3ed3e3c`: the add-on decides under its lock. One side effect: if reading the stored creator fails, the import now answers 403 instead of 500.
- **The Lore document said `lore.commit` opens snapshot and branch create only on a channel with no project (35).** Corrected in `f344565`.
- **The unit-test helper copied a reader it could have included, on a false premise (two problems).** Repaired in `01cbc47`, which also corrected this report.
- **Strangers could still tell whether Steam and the field pilot are on (39, two problems from the sweep).** Repaired in `2edcfc5`; these are the row marked "found by the round's sweep" above. Both leaks were older than this round.

The reviewers also left notes without a second reading: the answer-20 marker's ordering rests on how the live-connection library runs events, shown by two deliberate breakages rather than proved; the add-on test does not try an expired or a bot token; one payment frontend test checks source text rather than behaviour; the import test does not show that a clone happened in the allowed case.

All 8 repair tasks were recorded as fixed. As in earlier rounds, the repairs were not reviewed again.

#### Test results

- **Repeat runs.** Every touched server test target ran 3 times, and no test changed result: `channel_access_contract` 76 passed and 1 failed (the root-only test on the sandbox-only list); `lore_dependency_errors_contract` 6; `authz_default_deny_contract` 1; `wabi_sync_contract` 68; `payment_access_contract` 10; `workspace_contract` 15; `announcement_posting_contract` 2; `lore_capability_enforcement_contract` 26; `staff_peer_classification_contract` 6 passed and 1 failed (below); `resource_ownership_contract` 33; `project_wiki_bot_contract` 21; `staff_peer_actions_contract` 23; `resumable_upload_contract` 6; `lore_credential_contract` 21; `game_profile_contract` 7; `field_pilot_contract` 1; `payments_rails_contract` 8 (with its own feature); the server's unit tests 634 passed and 4 failed (all 4 on the sandbox-only list); the same filtered to Lore 30; the Lore add-on's unit tests 74.
- **Full `wabi-server` run at `2edcfc5`: 1495 passed, 13 failed, 12 skipped on purpose.** The run before, at `8787575`, had 1473 passed and 13 failed. Twelve failures are the sandbox-only list. `community_voice_never_relays_p2p_call_signaling` now passes, in the full run and in 3 repeats.
- **One real failure, not fixed.** `staff_peer_classification_contract::every_rank_helper_call_is_classified` fails every time (5 of 5 runs alone). The test lists every call of the rank helpers by the function it sits in. Two repairs in this round moved calls into new functions (`import_adoption_allowed` in `3ed3e3c`, `announcement_poster` in `564a1ad`), and the list was not updated. No permission check is wrong because of this, as far as the test output shows; but until the list is updated, the test does not catch a new unlisted rank call. The repair that found it did not run the test on the base commit.
- **Frontend.** `bun test --isolate src/lib`: 3687 passed, 3 skipped, 1 failed and 1 error, both from the missing `xlsx` library in the sandbox. `test/payment-access-store.fixture.test.ts`: 11 passed. `bun run check`: only the 4 known `xlsx` errors. The locale check passes; no new text was added in this round.
- **Desktop shell.** The builder ran the forwarder's tests with empty stand-ins for the two bundled helper programs that the build script requires: 7 passed in each of three runs, and the shell's whole unit-test target 78 passed. The later repeat-run check could not build the shell, because those stand-ins had been removed; it has no result. No release build was made.
- `python3 -m unittest discover -s scripts/tests`: OK.

Not run: the other packages in the workspace, the full-features build, the crash-injection tests, and anything in a browser, on a phone or on a desktop.

#### What is still visible or possible, and to whom

- **Optional features (39).** Any account credential, a guest's and a bot key included, still reads the whole add-on list (ids, versions, on/off and compiled flags, setting names, screen additions) and the Lore status. A member or guest sign-in still reads the whole payment policy, including the role names allowed to pay. A live Lore connect token also gets the Lore status (the agent's choice). Signed-in callers can still tell whether the field pilot is on. A server built without Lore answers 404 on the Lore probe, so anyone can still tell whether Lore is compiled in. An older cached web app whose sign-in has run out hides its add-on and payment buttons until it renews or reloads. Whoever runs the machine can read the payment policy and the add-on settings on disk.
- **Announcement channels (14).** Members, guests and bots still read and react, and can still upload, add gallery works, albums, incidents and wiki pages, vote, draw on boards, play games and share there, until the later tasks are built. Their earlier messages stay, and they can no longer edit them. Older apps still show the message box; a send is refused with the server's text. No screen creates an Announcement channel, and the first-run `#announcements` room is an ordinary text channel, open to everyone. Runtime plugins, which are trusted operator code, are not checked. Messages there are server-readable.
- **Wiki pages (30).** Any participant (member, guest, or bot with project access) can still read and edit every page; an edit never changes the author. Deletion cannot be undone. Wiki content is server-readable.
- **Lore projects (35).** Anyone with `lore.admin`, which you and admins hold, can still bring back, import over or link over a project, as long as the rank rule allows; whoever does it becomes its creator. A member with commit rights can still create, link, mirror or import on a channel with no project and no kept files. Bringing back a detached project checks Lore admin rights outside the add-on's lock, so two requests at the same moment could still race. A create that crashed after writing files can now be retried only by a Lore admin. A member with commit rights who belongs to the channel that holds a repository name can still link that name onto a new channel with no project, so both channels share it; that is a new question below.
- **The desktop tunnel (45).** A web page in an ordinary browser can still send simple requests without an `Origin` through the tunnel, and cannot read the answers, until the tunnel key is built. Any program on the same computer can still reach it with the right address, and can reach the tunnel's SOCKS port directly. Development builds also accept the development web address. If a real webview sends an origin outside the list, the app's own requests would be refused; nobody has tried it.
- **Uploads (46).** Anyone who obtains a live upload token, for example from the uploader's device or from a proxy that logs headers, can append the next bytes of that one upload until it completes. They cannot resume, complete or publish it. A wrong token gets a generic 500 error and stages nothing.
- **Steam.** A real ticket from a live flow is still checked with Steam only when Steam is on.
- **Whoever runs the machine** can read the logs and the database as before.

#### New questions for you from build round 8b2

The sweep raised four questions, and one choice waits for your confirmation. Nothing was changed for them:

1. Should a bot you run (a news feed, for example) ever be allowed to post in an Announcement channel? Today: never.
2. Does "optional features" in answer 39 also mean experimental replication and which add-ons are compiled into the server? The field pilot was read as included and is closed (`2edcfc5`).
3. May a member with commit rights link a repository name that another channel they belong to already uses onto a new channel, so both channels share that project? Or should that need Lore admin rights?
4. Should a bot's key read the payment rules (`GET /api/payments/access`)? Today it gets 401; before this round it got the answer a caller who is not signed in got.
5. To confirm: a Lore connect token also gets the Lore status, so `wabi-sync status` keeps working (the plan has what changes if you say no).

Before deploying, try with real browsers and machines:

- In a private browser window, open `/api/addons` and `/api/payments/access`: both should be refused. Then open Settings > Add-ons and the Lore and Project buttons after a fresh load, and again after more than 15 minutes idle with "remember me" on. Check the payment button the same way.
- Run `wabi-sync login` and `wabi-sync status` against the updated server.
- Make an Announcement channel through the API, and try posting, editing and a forum thread there as a member and as a moderator.
- On each desktop system you use (Windows, macOS, Linux), connect through private access and use the app normally: messages, pictures, video, uploads and a call. Then open the forwarder's address from an ordinary browser tab.
- If your deploy checks probe Lore or the add-on list, make them send a credential.

### Build round 8c1 (11 December)

Commits `b0cf1ca` to `14d06fb`, interleaved with two commits from other sessions that only record plans (`77da991`, `3be1b80`). This is the first 10 tasks of the build order's round 8c, "accounts, guests and hosting behaviour". **Nobody has tried any of this in a real browser, on a phone or on a second device.**

#### What you decided

Your answers as the plan records them (`docs/plans/2026-12-08-authorization-adjudication.md`):

- **1.** Guest access is off until you switch it on. A server that never saved the setting becomes off.
- **Fifth reply, 4.** Admins outside a private chat no longer see the names and chat ids of files stored there. You still see them, because answer 27 lets you remove such a file.
- **Fourth reply, call helper machines.** Who may add one becomes a setting. The agent added one line you did not ask for: a same-network route for a media room is given only to a helper that may carry calls. Only that line is built in this round.

The other tasks do not come from a new answer: four from leads the planners noticed and two readers confirmed (a blob upload labelled with a room the uploader cannot open, and breakout rooms cut loose by "keep channels"), and the rank-helper list that build round 8b2's repairs left out of date.

#### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| **1.** A guest is admitted only when the saved join setting has `allowGuest` exactly true and the mode is neither invite nor closed. With no saved setting, a setting without `allowGuest`, or a value that is not `true`, a guest gets 403 "Guest access is disabled on this server" and no account is made. `GET /api/public/auth-policy` then reports `allowGuest` false and keeps the other saved fields. The web app reads a missing value as off, and the first-run "Allow guest access" box starts unticked. No new text. | `2601bda`; a server unit test repaired in `14d06fb` | `guest_login_is_refused_until_the_owner_turns_guest_access_on` (`first_boot_onboarding.rs`); `a policy with no allowGuest value takes no guests` (`frontend/src/lib/components/settings/adminJoinPolicy.test.ts`) |
| **Fifth reply, 4.** Admin > Storage (`GET /api/server-center/storage`) and `GET /api/admin/uploads` leave out, for an admin who is not you, a file recorded in a DM or group that admin is not in, unless they uploaded it. A `dm-` or `group-` id with no live chat counts as hidden. The totals and per-kind counts still count every file, and a new field, `hiddenPrivateFiles`, gives how many rows were left out; it names no chat, file or uploader. `?channel_id=` for a hidden chat answers exactly as an unknown id. If a membership check cannot be read, the list answers 503 with no rows and no totals. | `fca84fe` | `admins_are_not_listed_files_stored_in_private_chats_they_are_not_in` (`admin_rank_contract.rs`) |
| **Fifth reply, 4.** An admin who is not you and tries to revoke someone else's file recorded in a DM or group they are not in gets one 403, "Files in private conversations are not revoked by server rank", whoever uploaded it, before the uploader and rank checks; 503 if the chat cannot be checked. Declared tightening: a lower-ranked member's file from a deleted DM or group can no longer be revoked by an admin (it answered 200 before); you still can, through answer 27's confirm. | `ea1583f` | `admin_revoke_refusal_for_a_private_chat_file_names_no_uploader` (`admin_rank_contract.rs`) |
| **Fifth reply, 4.** The admin blob list (`GET /api/blobs`) applies the same rule. It has no totals and no hidden count, and answers 503 when the check cannot be read. | `3c178cf`; this record corrected in `9b49e4d` | `admins_are_not_listed_blobs_tagged_with_private_chats_they_are_not_in` (`admin_rank_contract.rs`) |
| **Lead: blob upload label.** `POST /api/blobs/upload` with a `channelId` the uploader cannot open (a missing id of any shape, a DM or group they are not in, a ban, a role gate, an ordinary room a non-admin has not joined, or an empty id) answers 403 "channel tag refused", the same for every reason, and stores nothing; 503 if the check fails. Untagged uploads and uploads tagged with a room the uploader can open work as before. Without this, a member could label a blob with a private chat to keep it out of the admin list. | `158cef1`; this record corrected in `5e6bc9e` | `blob_upload_refuses_a_room_tag_the_uploader_cannot_open` (`admin_rank_contract.rs`) |
| **Fourth reply, call helpers (the agent's line).** `GET /api/lan/route` for a media room names only a helper paired with the call (media relay) power; with none online it answers 204, as it already did with no helper. Other kinds of route are chosen as before. | `8f7f7f2` | `a_media_room_route_is_only_given_to_a_call_helper` (`lan_access_contract.rs`) |
| **Lead: "keep channels".** Deleting a folder with "keep channels" moves only its direct rooms to the top level; deeper rooms keep their parent, so a breakout stays under its voice room and keeps that room's ban, membership and gate. Since the repair, the deleting admin's own web app shows the same until a reload, not every room at the top level. | `5e76cb2`; the web app matched in `7bb5efd` | `keeping_a_deleted_folders_rooms_leaves_breakouts_under_their_voice_room` (`channel_access_contract.rs`); `frontend/src/lib/channelStore.deletePreserve.test.ts` |
| **Lead: deleting a voice room.** Deleting a voice room with "keep channels" while a voice room sits directly inside it answers 400 before anything is written. Its text rooms may still be kept, and a plain delete still removes its breakouts with it. This is the cautious option (a) of a question that waits for you. | `0ace7db` | `deleting_a_voice_room_cannot_keep_its_breakouts` (`channel_access_contract.rs`) |
| **Records.** The q19 task's list of routes that change a room's parent now names this delete route; the plan and this report record that the earlier audit record wrongly called it clean. No code. | `917c5b3` | none (records only) |
| **The rank-helper list.** Two rows of `staff_peer_classification_contract` name the functions the rank calls moved into in build round 8b2 (`import_adoption_allowed`, `announcement_poster`). Both stay strict. Test only. | `b0cf1ca` | `every_rank_helper_call_is_classified`, which fails every time before this change and passes after it |

Each change of behaviour has a test that its builder saw fail on the old code, and the build records quote each failure. No stored record, event or projection changed: `upload_registry.json`, `blob_registry.json` and `admin_policies.json` are sidecar files. No setting was added; answer 1 changes what an unsaved, existing setting means.

Existing tests that were changed, and how:

- Three tests that create guests (`register_and_guest_apply_username_rules`, `new_names_refuse_every_invisible_format_character`, `fresh_forwarder_connections_cannot_reset_guest_creation_allowance`), and since the repair the server unit test `guest_joins_and_bot_creation_wait_for_an_invited_registration_to_claim_its_name`, first save a join setting that allows guests. Their assertions are unchanged.
- The blob list test writes two of its blobs straight into the registry, as stand-ins for blobs stored before the upload check, and adds a member to one room. Its assertions are unchanged.

#### What was blocked, held or left out

- **Blocked:** nothing. All 10 tasks are recorded as fixed.
- **Not built yet, later tasks:** the other 29 tasks of round 8c, among them signing out guests already inside when guest access closes (question 2); the Storage screen's explanation of the hidden count; the setting for who may add call helper machines and its screen.
- **Waiting for you:** what happens to breakouts when a voice room is deleted with "keep channels" (refused as built, always deleted with it, or as before).
- **Not done:** the `findings.json` and `examined.json` files still carry the old "clean" verdict for "keep channels", because they are regenerated from the run records; the correction is in the plan, this report and `planning-leads.json`.

#### What review found, and what was repaired

Independent AI reviewers read each commit, and a sweep read the code afresh. Four problems went to a second AI reader, and all four were confirmed.

- **Blocker: answer 1's change left a server unit test failing.** `guest_joins_and_bot_creation_wait_for_an_invited_registration_to_claim_its_name` creates a guest on a test server with no saved join setting. After `2601bda` the guest got 403 before it reached the race the test is about, so the test failed, and one of its checks passed for the wrong reason. The builder had run only the integration test files, not the server's unit tests. Repaired in `14d06fb` (test only): the test saves a setting that allows guests first, and the guest really waits again.
- **The plan still said the blob list was not built.** Corrected in `9b49e4d`.
- **The plan still said no planning-lead task was built.** Corrected in `5e6bc9e`.
- **The deleting admin's sidebar disagreed with the server after "keep channels".** The web app still moved every room under the folder to the top level until a reload. Display only; the server's checks were right. Repaired in `7bb5efd`, with a unit test.

The reviewers also left notes without a second reading: the blob list's 503 path has no test, and its test covers a group but not a live DM; the blob upload's 503 path can hint that a room exists; the upload test tries no moderator or bot key; the guide said "the owner" turns guests on where any admin can.

All 4 repair tasks were recorded as fixed. As in earlier rounds, the repairs were not reviewed again. While one repair ran, it briefly stashed and restored the whole working tree as another session was writing plan files; those files were committed afterwards in `3be1b80`, and both JSON files in it still parse.

#### Test results

- **Repeat runs.** Seven touched server test files and the server's unit tests ran 3 times each, and no test changed result: `admin_rank_contract` 9; `authz_default_deny_contract` 1; `first_boot_onboarding` 30; `lan_access_contract` 2; `staff_peer_classification_contract` 7; `tailcat_private_access_contract` 8; `channel_access_contract` 78 passed and 1 failed (the root-only test on the sandbox-only list); the server's unit tests 634 passed and 4 failed (all 4 on the sandbox-only list).
- **Full `wabi-server` run after the repairs, at `14d06fb`: 1504 passed, 12 failed, 12 skipped on purpose.** All 12 failures are the sandbox-only list. The run before, at `2edcfc5`, had 1495 passed and 13 failed; `every_rank_helper_call_is_classified` now passes.
- **Frontend**, run once: `bun test --isolate src/lib` 3690 passed, 3 skipped, 1 failed and 1 error, both from the missing `xlsx` library in the sandbox. `bun run check`: only the 4 known `xlsx` errors. The locale check passes; no new text was added.
- Nothing under `src-tauri/` changed, so no desktop shell tests were run.

Not run: the other packages in the workspace, the full-features build, the crash-injection tests, and anything in a browser, on a phone or on a second device.

#### What is still visible or possible, and to whom

- **Guests (1).** Any admin, not only you, can still switch guests on in Settings › Admin › Who can join, as before. A server that already saved `allowGuest` true keeps admitting guests; the sweep found that the old setup screen ticked that box by default and the old admin screen saved it when someone changed the join mode. Guests already signed in keep their sessions until question 2 is built. A setting file that cannot be read still answers 500 and admits nobody. The limit of 5 guest attempts an hour per address is counted before the check, so deploy probes that log in as a guest use it up.
- **Files in private chats (fifth reply, 4).** You still see every file and blob. Members of the chat see its files, and an admin sees their own uploads. Admins still see complete totals and the hidden count. A file uploaded in a public room and later linked in a DM is still listed, because rows are hidden by the room recorded at upload. An admin who guesses a file name still learns from the revoke refusal that it is in a private chat they are not in. `/uploads/{filename}` still serves a file to anyone who holds its name, and any signed-in account or paired helper can read a blob by its hash. Blobs stored before the upload check, and later uploads of the same bytes, keep their first labels. Whoever runs the machine can read `upload_registry.json`, `blob_registry.json` and the files on disk.
- **Same-network routes.** Registered members still get same-network routes for file downloads, uploads and the cache to any online helper that reported a local address. `/api/lan/discover` still lists every such helper, and helpers found on the local network by mDNS are still assumed to carry calls.
- **Breakouts.** You or an admin can still take a breakout out from under its voice room on purpose (moving it in the channel settings), or delete it with its voice room. A voice room's text rooms can still be kept. Breakouts that earlier folder deletes cut loose stay at the top level; this round does not repair them.
- **Whoever runs the machine** can read the logs, the database and the sidecar files as before.

#### New questions for you from build round 8c1

The sweep raised three questions. Nothing was changed for them:

1. May any admin switch guest access on, or only you? Today any admin can, and your answer said "the owner".
2. Many servers saved `allowGuest` true without anyone choosing it (the old setup screen ticked it by default; the old admin screen saved it when the join mode changed). Treat a saved true as your choice (as built), or turn such servers off once?
3. Should deleting a voice room while keeping its rooms also be refused when it holds a text room? Today the text room is kept; recommended as built.

Before deploying, try with real browsers and machines:

- The login screen and the first-run setup screen on a server with guests off; then turn guests on in Settings › Admin › Who can join and join as a guest.
- Admin > Storage as an admin who is not in a private chat that has files, and as you.
- Delete a folder with "keep channels" that holds a voice room with a breakout; check the sidebar before and after a reload, and that a person banned from the voice room still cannot open the breakout.
- If your deploy checks log in as a guest, turn guests on first or sign in as a member instead.

### Build round 8c2 (11 December)

Commits `eafd701` to `dd7342c`, with one commit from another session that only records your ninth reply (`1e244f5`). This is 12 more tasks of the build order's round 8c, "accounts, guests and hosting behaviour". **Nobody has tried any of this in a real browser, on a phone, in a real terminal against a real server or on a second device.**

#### What you decided

Your answers as the plan records them (`docs/plans/2026-12-08-authorization-adjudication.md`):

- **2.** When guest access closes, whoever closes it chooses between signing guests out at once and a gentler notice. Only the first half is built in this round.
- **9.** A setting; by default look-alike names are refused and you get a list of existing clashes. Only the refusal is built.
- **10.** The member is told that staff reset their password, and a record is kept. Only the server half is built.
- **12.** Notifications to a person's devices stop after a ban, a password reset or sign-out everywhere.
- **24.** Expired messages never return when a deleted private chat is opened again, a defect fixed regardless of the rest of the answer.
- **Fifth reply, 8.** Signing one device out closes that sign-in's other open tabs; other devices are left alone.
- **Eighth reply, U2.** When a refresh token that was already used comes back, only the sign-in it belongs to is ended.

Two tasks come from a lead the planners found and two readers confirmed, not from a new answer: a member who changed their own password was signed out on every device within about 15 minutes, including the device they used.

#### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| **2.** Whenever guest access is closed (the guest switch off, invite-only, a saved closed mode, raid mode, the desktop-hosted server, or a join setting that cannot be read), every guest account is signed out: its sessions get the existing durable account cut-off, its Socket.IO connections get the "auth revoked" event and are cut, and its refresh answers 401 "Guest access is closed on this server". This runs when the join setting is saved, when raid mode starts, once at startup and before every 60-second guest pass. Since the repair, a guest whose account is made as access closes is checked again before any token is issued, revoked, and refused with 403. | `eafd701`; repair `3738d36` | `guest_admission_shutoff_contract.rs`: `closing_guest_access_signs_out_guests_with_or_without_a_socket`, `every_closed_variant_closes`, `a_guest_refresh_names_the_closing`, `a_restart_while_closed_signs_out_at_boot`, `a_desktop_hosted_server_signs_out_existing_guests_at_boot`, `a_guest_created_as_access_closes_is_refused_and_revoked`, `open_guest_access_touches_nobody` |
| **24.** When `create-dm` makes a deleted DM again, it first deletes that DM's expired messages, however many, and sends `message-deleted` for each; if that fails, it answers "Failed to open DM" and makes nothing. Opening a DM that still exists is not swept there. The background retention pass also visits every channel with its own retention entry, deleted ones included. Since the repair it takes the retention lock one batch at a time, so message sends are not held up for a whole channel, and one message that will not delete no longer stops the rest of its channel. | `d96d3e2`; repair `7353e20` | `channel_access_contract.rs::expired_messages_do_not_return_when_a_deleted_dm_is_reopened`; unit tests in `api::retention_policy`, among them `sweep_loops_past_the_batch_limit_and_keeps_unexpired_messages`, `a_waiting_sender_gets_the_policy_lock_between_batches` and `one_failing_delete_does_not_stop_the_rest_of_the_channel` |
| **12.** Every push goes through one function. It sends nothing while the account is banned, switched off or missing, and drops and deletes each device whose registering session was cut off: an account sign-out, a staff reset, a ban's sign-out, sign-everyone-out, or a password change made from another session. Each record in the `web_push.json` sidecar gained two optional fields, the session's id and time; older files load unchanged. A device that registers while its session is being signed out is removed and gets 401. Since the repair, a device that registers again while a push is being worked out is not deleted by mistake. The web app re-registers push after a successful password change. | `f5bc91d`; repair `646e7f3` | `push_revocation_contract.rs` (10 tests, among them `real_server_ban_stops_push`, `staff_reset_stops_push`, `sign_everyone_out_stops_push_for_all` and `sending_to_a_signed_out_account_attempts_no_delivery`, which goes through the real send function); `push_store::tests::deleting_a_judged_record_keeps_a_device_that_registered_again_meanwhile`; `frontend/src/lib/api/changePasswordPush.test.ts` |
| **Fifth reply, 8: sign-in ids.** Every access and refresh token from a login, registration or guest join carries the id of its sign-in, and a refresh keeps it. Older tokens with a plain id work as before; refreshing one starts a new sign-in. | `45f1d69` | `api::auth::tests::one_sign_in_shares_an_id_across_its_tokens_and_refreshes`; `state::tests::a_sign_in_entry_refuses_only_that_sign_in` |
| **Fifth reply, 8: sign-out.** `POST /api/auth/logout` with a token that carries a sign-in id, even an access token expired up to 31 days, writes one `signin:` entry in the existing revocation list. Every token of that sign-in is then refused; its Socket.IO connections close before the answer; call-state (`/ws`) connections close at their next once-a-second check; its refresh token gets a plain 401. A second sign-out writes nothing. Bot keys keep today's 403 or 401, and a plain-id token still revokes only itself. Since the repair, a sign-out is never skipped because an account cut-off already covers the token, so it also ends a sign-in whose own password change kept it going. | `03cbef8`; repair `4d7b528` | `single_device_signout_contract.rs` (8 tests, among them `signing_out_one_sign_in_closes_its_tabs_and_leaves_other_devices`, `a_pre_change_token_still_ends_a_sign_in_that_changed_its_password` and `signing_out_closes_the_sign_ins_call_state_connections_only`) |
| **Fifth reply, 8: push.** Signing out deletes the push devices that sign-in registered, and a push skips any device of an ended sign-in. | `6c16dc3` | `push_revocation_contract.rs::signing_out_one_sign_in_stops_its_push_only`, `::ended_sign_in_gets_no_push_at_delivery` |
| **Fifth reply, 8: the terminal client.** Logging out (`o` or `:logout`) sends `POST /api/auth/logout` with the old token, waiting at most 5 seconds, and logs out locally either way. Since the repair, switching to another server does the same for the old server, clears the saved token before the new address is saved, and the client closes its own live connection and drops live messages once signed out. | `de0a0f3`; repair `9607d41` | `wabi-tui` unit tests, among them `server_switch_drops_token_and_queues_old_server_logout`, `logout_key_queues_server_logout_and_closes_live`, `logout_reports_a_401_as_the_sign_in_not_ended` and `logout_gives_up_on_a_silent_server_within_about_five_seconds` |
| **Lead: out-of-date refresh token.** A refresh token refused only because it is older than a password change, a sign-everyone-out or an account cut-off gets a plain 401 that writes nothing and signs out nobody. Only a token that was already used counts as reuse. | `1282da5` | `api::auth::tests::refresh_after_own_password_change_does_not_sign_out_everywhere`, `::refresh_after_sign_everyone_out_is_refused_without_a_new_cut_off` |
| **Lead: changing your own password.** The answer to a password change carries a new token pair that continues the same sign-in, and the web app stores it, so the device used stays signed in; every other device is still signed out. Since the repair the web app renews an expired access token before sending, so its own retry no longer throws the new pair away. | `de595e7`; repair `ee47068` | `api::auth::tests::own_password_change_returns_a_pair_that_survives_the_cut_off`; `frontend/src/lib/api/changePasswordKeepsDevice.test.ts` (5 cases) |
| **U2.** A refresh token that comes back after it was already used ends only its own sign-in ("token reuse detected; this sign-in was ended"); the person's other sign-ins stay. A token from before sign-in ids still signs the person out everywhere, with the old message. | `f28e5f5`; this record corrected in `dd7342c` | `api::auth::tests::reused_refresh_ends_only_its_own_sign_in`, `::reused_old_style_refresh_still_signs_out_everywhere` |
| **9.** A new account name or handle, or a rename, that only looks like another account's name or handle is refused, in the WabiDB users check that every create and rename passes: registration, guest names, renames over REST and the live connection, and bots. Names are compared by Unicode's confusable-character table after NFKC and lowercase. Registration answers 400 "Username looks too much like another account's name" (or "Handle ...") before an invite is spent. The service bot `hermes-bot` is checked only for an exact copy. Since the repair, a rename that only changes letter case is checked too. The check is always on; the setting and your list are later tasks. | `9363348`; repair `8b5be45` | `first_boot_onboarding.rs`: `lookalike_names_are_refused_on_register_guest_and_rename`, `lookalike_clash_does_not_burn_an_invite`, `case_only_rename_into_a_lookalike_is_refused`; `wabidb` unit tests in `projections::users` |
| **10.** A staff password reset is written to a new sidecar file, `staff-password-resets-v1.json`, before the password changes. If it cannot be written the reset answers 503 and nothing changes; if the password write then refuses, the entry is removed. The password-login answer carries `staffPasswordReset: {"at": ...}` until the member sets their own password. Only you can list the record (`GET /api/admin/users/password-resets`); an admin gets 403. Since the repair no entry is ever dropped. | `269aa26`; repair `30923e8` | `account_credential_contract.rs`: `staff_reset_is_recorded_and_announced_until_the_member_sets_a_password`, `refused_resets_leave_no_record`, `only_the_owner_reads_the_reset_record`, `unrecordable_reset_does_not_change_the_password`; unit tests in `api::staff_resets`, among them `many_later_resets_never_drop_an_open_notice_or_its_entry` and `a_reset_refused_after_recording_leaves_no_entry_and_no_notice` |

Each change of behaviour has a test that its builder saw fail on the old code, and the build records quote each failure. No WabiDB record, event or projection changed: sign-out reuses the existing token entry in the revocation list, and `web_push.json` and `staff-password-resets-v1.json` are sidecar files (the second is listed among the instance's sidecar files and in `docs/architecture/INSTANCE_RECOVERY_INVENTORY.md`). No setting was added. Answer 9 adds three libraries to `wabidb` (`unicode-security`, `unicode-normalization`, `unicode-script`, each declared "MIT/Apache-2.0"); the licence check that CI runs could not run in the sandbox.

Existing tests that were changed, and how:

- Five test files that use guests (`admin_role_contract`, `channel_access_contract`, `realtime_security_contract`, `service_access_contract`, `whiteboard_policy_security_contract`) now save a join setting that allows guests before the server starts. With answer 1 a server with no saved setting is closed, so the new startup pass signed their guests out and 24 tests failed. No assertion was changed or removed.
- Two refresh tests expected a reused token to sign out every device and now, following your U2 answer, expect it to end its own sign-in; they still check that the token is refused. They were renamed `reused_refresh_token_below_a_password_cut_off_still_counts_as_reuse` and `concurrent_refresh_copies_cannot_both_mint_and_reuse_ends_the_sign_in`.
- One sign-out test added earlier in the round expected no write when an account cut-off already covered the token; after the repair it expects one write, as answer 8 requires (`a_sign_in_under_an_account_cut_off_is_still_ended_once`).
- One push test was renamed to say what it proves: `owner_revoking_the_token_that_registered_a_device_removes_that_device`. Its checks are unchanged.

#### What was blocked, held or left out

- **Blocked:** nothing. All 12 tasks are recorded as fixed.
- **Not built yet, later tasks:** the gentler guest notice and its grace time (2); the setting for look-alike names and your list of existing clashes (9); the screens that tell a member about a staff reset and show you the list (10; built on 23 December on the audit branch, not live); delete-for-me-only for private chats (24); the web and desktop app telling the server when someone signs out (`f8-web-signout-tells-server`, round 8f). Until that last one is built, signing out in the web or desktop app does not end the sign-in on the server, and the server keeps that device's push record whenever the app's own push unsubscribe is refused (for example once the access token has expired); only the terminal client and direct requests reach the new sign-out. The owner's phone check for sign-out push is moved to that task.
- **Not built, found by review:** the web profile screen shows a generic "Not saved. The server did not save it. Try again in a moment." when a rename is refused as a look-alike or a copy, instead of the reason. Mapping that refusal to its own message in every locale is a frontend follow-up.
- **Waiting for you:** the two new questions below.

#### What review found, and what was repaired

Independent AI reviewers read each commit, and a sweep read the code afresh. 21 problems went to a second AI reader: 19 were confirmed and 2 judged not a problem (an old-style refresh was said to be untested, but a later commit in the round tests it; the missing staff-reset screens are already a planned task). None was rated a blocker.

- **A guest could stay signed in after guest access closed (2).** If a guest's account was made while a closing pass was running, the pass could mark the closing as done without that guest, and the guest stayed connected as long as access stayed closed. Repaired in `3738d36`: a new guest is checked again after its account is made and before any token is issued.
- **The restart test did not run the startup pass (2), and the desktop-hosted case was untested.** Repaired in `3738d36`: the test now starts the real socket layer, and a new test covers the desktop-hosted server.
- **The expired-message sweep held the retention lock for a whole channel (24),** which would hold up every message send on the server while a large backlog drained, and **one message that would not delete stopped its whole channel and blocked reopening that DM.** Both repaired in `7353e20`.
- **The owner's revoke of one token was described as signing that session out of push (12).** It removes only a device registered with that exact token, and the device can refresh. Repaired in `646e7f3` by making the test name, comments and build record say what it does; changing what the route does is a new question below.
- **The push tests never went through the real send function, and a device registering again during a push could be deleted (12).** Both repaired in `646e7f3`.
- **Sign-out answered "done" without ending a sign-in that a password change had kept going (8; also the sweep's main finding),** and **the call-state connection had no test.** Repaired in `4d7b528`; the code comment that said every connection closes before the answer was corrected for `/ws`.
- **Push after sign-out does not stop in the web or desktop app (8),** because they never call the sign-out route. No server change was needed; the build record now says this task is server-side only until round 8f (`7671087`).
- **The terminal client (8):** switching server kept the old token and could send it to the new server, a credential leak between servers that `AGENTS.md` rule 10 forbids (older than this round); logout never closed its own live connection; and the tests covered only how the request was built. All repaired in `9607d41`.
- **A rename that only changed letter case could make a look-alike (9),** for example "iena" renamed to "Iena" next to an existing "lena". Repaired in `8b5be45`. The report's claim that the web screen shows the server's refusal text was wrong; that part is the frontend follow-up above.
- **The newest-1000 cap on staff resets let an admin push their own reset out of the record (10),** and the clean-up after a refused reset was untested. Repaired in `30923e8`: nothing is dropped, and the clean-up has tests.
- **The web app threw away the new token pair when its access token had expired (password change),** and its race test passed for the wrong reason. Repaired in `ee47068`.
- **This plan still called the duplicated-tab case held.** Corrected in `dd7342c`.

The sweep also left two notes: closing guest access and signing out do not end a call on the experimental LiveKit relay (the docs now say so), and the race in the first point above. As in earlier rounds, the repairs were not reviewed again.

#### Test results

- **Full `wabi-server` run after the repairs, at `dd7342c`: 1559 passed, 12 failed, 12 skipped on purpose.** All 12 failures are the sandbox-only list. The run before, at `14d06fb`, had 1504 passed.
- **Repeat runs.** The whole `wabi-server` package ran 3 times: 1559 / 12, 1559 / 12 and 1558 / 13. The thirteenth failure, `wabi_sync_contract::health_probe_answers`, came once, with "Text file busy" while the test started a stand-in Lore program it had just written; it passed in the other two full runs and in 5 of 5 runs alone. It looks like a race between that test and other tests starting programs in the same process, not this round's change, but that is not proven. `wabidb` (980 unit tests passed) and `wabi-tui` ran 3 times with no failure and the same result each time.
- **Frontend**, run twice with the same result: `bun test --isolate src/lib` 3697 passed, 3 skipped, 1 failed and 1 error, both from the missing `xlsx` library in the sandbox. `bun run check`: only the 4 known `xlsx` errors. The locale check passes; no new text was added.
- Nothing under `src-tauri/` changed, so no desktop shell tests were run.
- **The route list.** `269aa26` added a route (`GET /api/admin/users/password-resets`) without updating `docs/audits/authz-routes.json`, so the repository's script check (`python3 -m unittest discover -s scripts/tests`) failed after the round. The list was regenerated with this record and now has 378 routes; the script check passes, and the fence test `authz_default_deny_contract` passes against it (the new route refuses a caller with no credential). The figures of 377 routes elsewhere in this report are from before this round.

Not run: the full-features build, the crash-injection tests, the `wabi-lore` package, the licence check, and anything in a browser, on a phone, in a real terminal against a real server or on a second device.

#### What is still visible or possible, and to whom

- **Guests (2).** A call relay password already handed out to a guest stays valid for up to 24 hours, and a call on the experimental LiveKit relay is not ended. If guest access is closed and reopened by hand between two passes with no request in between, nobody is signed out for that window. A join setting that cannot be read for a moment signs every guest out, on purpose. Each restart while closed writes one more revocation entry per remaining guest. Because of answer 1, a server that never saved a join setting signs out every guest at its first start after this update. A guest refused at creation keeps an account row with no tokens, which the existing guest clean-up removes later.
- **Expired messages (24).** A deleted DM or group that relies on the default retention, with no entry of its own (most of them), is still not swept in the background: its expired messages stay in the database, where whoever runs the machine can read them, until it is reopened. No member is served them while the chat is deleted. A message whose delete keeps failing stays, and the DM it is in cannot be reopened. Deleted messages stay in the server's event log, as for every delete.
- **Push (12 and 8).** A session that simply expires keeps its push. A ban's device records stay in `web_push.json` while the ban lasts; after it is lifted, and after sign-everyone-out, a phone stays silent until Wabi is opened and signed in. At upgrade, older records with no session recorded, of members who changed their own password after subscribing, are dropped at the next push. Your revoke of one token by its id removes only a device that token registered (since 22 December, `6e9ce43`, on the branch only, it ends the whole sign-in and removes all its push devices). A device that signs out while offline never reaches the server and keeps push. Whoever runs the machine can read `web_push.json`.
- **Sign-out (8).** In the web and desktop app, sign-out does not yet reach the server. Anyone holding a stolen access token of a sign-in, even one expired up to 31 days, can end that sign-in, which signs that device out and gains nothing else. Tabs signed in separately, Lore connect tokens and bot keys are not ended. A call on the experimental LiveKit relay is not ended. After a downgrade to an older server, ended sign-ins' refresh tokens work again until they expire. Older tokens without a sign-in id keep today's rule. In the terminal client, a failed or timed-out logout request is only logged, and that sign-in stays valid on the server until it expires.
- **Refresh and password change.** A replayed refresh token now ends only its own sign-in, so a thief holding tokens of several of a person's sign-ins stays in the ones not replayed (the narrowing you accepted). If the server refuses an access token the app still thinks is fresh, the app's own retry drops the pair from a password change and that device is signed out at its next refresh, as before.
- **Names (9).** Accounts stored before the change keep their look-alike names. Some honest names are now refused (for example "userl" next to "user1"). The refusal tells the person a similar account exists, but not which.
- **Staff resets (10).** No screen tells the member yet. The record grows without limit, about 150 bytes a reset. Whoever runs the machine can read and edit the file, so it is not tamper-proof. A crash between the record and the password write leaves an entry for a reset that did not happen.
- **Whoever runs the machine** can read the logs, the database, the revocation entries and the sidecar files as before.

#### New questions for you from build round 8c2

1. Should a ban, a sign-out or closing guest access also take that person out of a call on the experimental LiveKit relay? Today nothing on the server ends such a media connection. Recommended: say so in the docs now (done), build the removal later.
2. Should your single-token sign-out (`POST /api/admin/revoke/token`) end the whole sign-in that token belongs to, and its push devices? Today it ends that one token, so the device signs straight back in by refreshing. Recommended: yes. **Built on 22 December** (`9bc9138`, `6e9ce43`, on the branch only, not yet independently reviewed): the tool asks for your password again and ends the whole sign-in; you were unsure, so the second part is the agent's choice.

Two more the sweep raised were settled on the recommended side and can be reversed: signing out from any tab of a sign-in ends it even after a password change kept it going, and a guest being created as guest access closes is refused.

Before deploying, try with real browsers, machines and a phone:

- Close guest access, and start raid mode, with a guest signed in on a second browser; the guest should be signed out at once.
- In a DM with a short message timer, let a message expire, delete the DM, start it again, and check the expired message does not come back.
- On a real phone: push after a ban, a staff reset and sign-everyone-out; then sign in again and check push returns.
- With two tabs of one sign-in and a second device, sign out in the terminal client or by a direct request, and check that only that sign-in ends (the web app does not send it yet).
- Change your own password and wait more than 15 minutes, with and without "remember me"; the device you used should stay signed in and a second device should not.
- Duplicate a tab without "remember me", wait 16 minutes, and check a second device stays signed in.
- Rename an account by letter case only, next to a look-alike name, in the web app.
- The terminal client's logout and server switch against a real server.

### Build round 8c3 (11 December)

Commits `e14a7d5` to `4922d76`, interleaved with other sessions' commits that only record your tenth and eleventh replies and the plans for them (`6078352`, `28bbc97`, `c2bc408`, `6e07fea`, `2ec87d0`). This is 8 more tasks of the build order's round 8c: your answers about backups, the experimental copy server and the console door, and one test race. **Nobody has tried any of this in a real browser, on a real desktop, on a phone, in Docker, on a real server or on a second device.**

#### What you decided

Your answers as the plan records them (`docs/plans/2026-12-08-authorization-adjudication.md`):

- **42.** Everyone is signed out after an older backup is restored. The agent's choice added that restoring a live checkpoint also signs everyone out; this round amended that choice (below).
- **43.** Left to the agent's judgement: the experimental copy server does not receive the sign-in key; the operator sets it by hand on a switch-over.
- **44.** Left to the agent's judgement: the emergency console commands get their own local-only door. The build must not leave you without a working recovery path, and you change how you run those commands once. The agent's choice: when an operator secret is set and the door cannot open, the server refuses to start and names the port.

One task is not an answer: the "Text file busy" failure of `wabi_sync_contract::health_probe_answers` seen in round 8c2's repeat runs.

#### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| **42, command-line restore.** A plain `wabi-instance-snapshot restore` of a stopped backup writes a new random sign-in key (`data/jwt_secret`, 64 hex characters, mode 0600) into the restored copy and prints that everyone is signed out and what the backup cannot contain. A `--passive-replica` restore keeps no key, and `activate-passive` refuses until the operator copies the old Authority's key by hand (a new step 4 in the passive move in `BACKUP_AND_RECOVERY.md`). Controlled moves and live (V2) checkpoints keep the archive's key. The rehearsal scripts sign in again after a restore and check old tokens get 401. | `e9c6e71`; repairs `3b91362`, `c89f490`, `4922d76` | `instance_archive::tests`: `plain_restore_writes_a_new_signing_key`, `controlled_move_restore_keeps_the_archive_signing_key`, `passive_replica_restore_holds_no_signing_key`, `env_key_warning_names_the_variable_that_is_set`; `instance_archive::live::tests::live_restore_keeps_the_checkpoint_signing_key_and_stays_fenced`; `stopped-tree-audit.test.py::test_rotated_signing_key_is_opt_in_and_checked` |
| **42, restore by copying files.** A new command, `wabi-instance-snapshot rotate-signing-key --data-dir <dir>`, refuses a running server, a legacy root lock, a tree missing its keys and a writer-fenced tree, then writes a new key. "Restore onto a clean Authority" in `BACKUP_AND_RECOVERY.md` gained it as step 7 (eleven steps now). Since the repair the complete new key is written beside the old one and renamed into place, so an interrupted run leaves the old key, and the step says which user runs it and how a Docker operator builds the tool. | `45a96cd`; repairs `c89f490`, `4922d76` | `instance_archive::tests`: `rotate_signing_key_replaces_only_the_key`, `rotate_signing_key_refuses_a_live_writer`, `rotate_signing_key_refuses_a_fenced_tree`, `rotate_signing_key_refuses_a_tree_without_its_keys`, `a_failed_key_write_leaves_the_old_key_in_place`; `install_from_nothing_contract::a_blank_machine_reaches_two_people_talking_and_a_restored_backup` (an access token from before the copy gets 401) |
| **42, the desktop app.** Restore in the hosting settings writes a new key into the restored community before it is put in place; if that fails, nothing is replaced. Since the repair it also empties the device list in `web_push.json` (keeping its keys and each member's push preferences), so no device from before the restore gets push until its person signs in again; the app then re-registers it by itself where the browser still allows notifications, and the hosting page forgets the owner's dead sign-in and opens its sign-in form. The restore texts in English, Spanish and Thai say everyone, you included, signs in again and list what comes back as it was; the Spanish and Thai were written by the agent, not a native speaker. | `9a5e52f`; repairs `5b266e6`, `4922d76` | `hosting::archive::tests`: `install_restore_writes_a_new_signing_key_and_keeps_the_snapshot`, `install_restore_drops_push_devices_but_keeps_vapid_keys`, `install_restore_removes_an_unreadable_push_file`; `scripts/host-safety` `real_authority_owner_restart_profile_lock_snapshot_and_restore` (old access and refresh tokens get 401); `frontend/src/lib/desktopHostFlow.test.ts` ("desktop snapshot restore") |
| **42, whatever the key source.** A plain restore, `rotate-signing-key` and the desktop restore also leave a private marker, `data/signed-out-on-restore`. On its first start from that tree, before it serves anything, the Authority records the existing sign-everyone-out entry in its revocation list, then removes the marker; if it cannot do either, it refuses to start. A marker that is a link is not skipped. So old sign-ins are refused even when the server signs with `WABI_JWT_KEY` or `JWT_SECRET` from `.env`, which is how `scripts/launch.sh` and Docker Compose set it up. The existing Lore connect-token check honours the same entry, so `wabi-sync` logins made before the restore end too. | `4922d76` | `restore_sign_out_contract.rs` (the real server and tool with `WABI_JWT_KEY` unchanged: plain restore, and `cp -a` then `rotate-signing-key`; old access and refresh tokens get 401, a plain restart signs nobody out); `auth_revocation_recovery_contract::a_restore_sign_out_marker_is_applied_once_and_never_skipped`; `lore_auth::tests::the_restore_sign_out_marker_ends_connect_tokens_made_before_it`; `instance_archive::tests::plain_restore_and_key_rotation_leave_the_sign_out_marker` |
| **43.** `jwt_secret` is off the experimental sidecar lane's list: the Authority never sends it, the copy answers 400 to it and never lists it. A copy made before this change still holds the key until it is deleted by hand. | `2caa109`; docs corrected in `8c12489` | `instance_sidecars::tests::signing_key_is_never_a_sidecar`; `db_replica_process_contract::stopped_encrypted_baseline_then_verified_upload_catch_up` (a forged key upload gets 400 and the copy never holds the key) |
| **44, the door.** With `WABI_OPERATOR_SECRET` set, the Authority opens a second listener on `127.0.0.1` only, on `WABI_OPERATOR_PORT` (default 3091). It serves `/api/operator` (status, reset-owner, revoke-all) and the checkpoint routes and nothing else; the existing check (loopback caller, no forwarding header, the secret) still applies. If the door cannot open, the server refuses to start before it opens its data. Without a secret there is no door and the log says so. The service gateway refuses a loopback entry on the door's port. Since the repair the three break-glass routes keep the per-caller rate limit (default 10 a second, burst 20) and the request timeout they had on the main listener. A later read-only review of the repairs found that this limit protects little: it does not cover the checkpoint routes, which check the same secret, and because every caller of the door is 127.0.0.1, any local program can keep the three routes answering 429 to the real operator. Both were also so on the main listener. The planned fix (tasks `r2-`, not built) removes the limit and relies on a long random secret, with a loud warning for a short one. | `9d88280`; repair `f962f5d` | `operator_door_contract.rs` (8 tests, among them `operator_door_serves_break_glass_and_checkpoints`, `defaulted_operator_port_that_cannot_open_refuses_to_start`, `operator_door_opens_on_its_own_loopback_port` and `operator_door_rate_limits_repeated_secret_attempts`); `service_access_contract::registry_refuses_the_operator_port` |
| **44, the main listener.** It answers 403 to every `/api/operator` path, whatever the caller, headers or secret, with a message naming the operator port. | `88d8118` | `operator_door_contract.rs`: `main_router_refuses_operator_paths_even_for_a_console_caller`, `operator_port_serves_and_main_port_refuses` |
| **44, the tests.** Every existing test that sent `/api/operator` requests now sends them through the door's router. Since the repair, the tests that run a recovery publisher also build the main router first, as startup does, so its restart worker is attached. | `228707a`; repair `c9b9826` (test only) | the existing checkpoint, recovery-publication and recovery-peer operator tests; `genuine_crash_tests` now asserts the worker is attached |
| **Test race.** Tests that write a stand-in program and run it at once now install it with a helper that never holds the file open for writing, which removes the "Text file busy" race. A check fails if any test file writes such a program with `fs::write`. | `e14a7d5`; repair `0656c4e` (test only) | `wabi_sync_contract::a_fake_program_runs_at_once_while_other_threads_start_processes`, `::no_test_writes_a_program_with_fs_write` |

Each change of behaviour has a test that its builder saw fail on the old code, and the build records quote each failure; the exceptions are one small unit test of the door's start-up plan, written together with its function, and the live-checkpoint test, which pins behaviour that was already right and was seen failing only with its guard switched off for a moment. No WabiDB record, event or projection changed: the sign-out uses the existing sign-everyone-out entry, and the marker and `web_push.json` are files. One setting was added, `WABI_OPERATOR_PORT`; with no value it is 3091, and a malformed value refuses to start rather than open anything.

Existing tests that were changed, and how:

- The host-safety restore test checked that the restored key equals the snapshot's; it now checks that it differs, as answer 42 requires, and that old tokens get 401. Its other identity checks stay.
- Two passive-move tests copy the key by hand right after the restore, as the new procedure requires; every assertion is unchanged.
- The rehearsal scripts' tree comparisons allow only `data/jwt_secret` to differ after a plain restore, through a new opt-in flag of `stopped-tree-audit.py`; without the flag a differing key still fails.
- The operator tests moved to the door's router, with no status or assertion changed.

#### What was blocked, held or left out

- **Partly fixed:** the command-line restore task. The record's choice said restoring a live checkpoint also signs everyone out. A live (V2) restore is always inactive and fenced, and the restore and its later verification check its key against the checkpoint, so writing a new key there would break them, and no command can start such a copy as a server. The choice for 42 was amended in `3b91362`: the sign-out applies when a live checkpoint is first activated or promoted, and no such path exists yet. Writing a new key at that point is not yet a task in the build order.
- **Not changed, on purpose:** the three-site rehearsal still expects the live copy to hold the key, because its sidecar lane copied it until `2caa109`; that script was not run (it needs a real frontend build, blocked by the sandbox's network).
- **Left as follow-ups:** making `rotate-signing-key` give the new key the old file's owner when run as root; putting `wabi-instance-snapshot` into the Docker image; letting upload copies continue after a failed sidecar sync.
- **Waiting for you:** the new questions below.

#### What review found, and what was repaired

Independent AI reviewers read each commit, and a sweep read the code afresh. 15 problems went to a second AI reader, and all 15 were confirmed; one from the sweep was the same as one from the review. None was rated a blocker.

- **A server whose key comes from `.env` signed nobody out (42; the sweep's main finding).** The server prefers `WABI_JWT_KEY` or `JWT_SECRET` over the file, and `scripts/launch.sh` always writes `JWT_SECRET` into `.env`, so a restore wrote a key that was never used and every old sign-in, banned people's included, kept working; the warning was printed only when the restore could see the variable itself. Repaired in `4922d76` with the marker described above.
- **Lore connect tokens survived every restore, and the docs did not say so (42).** Ended by the same repair; the docs and restore texts now say so.
- **The key swap deleted the old key before writing the new one (42).** A crash in between left a tree neither the server nor the command would accept. Repaired in `c89f490` (write, then rename).
- **The new step did not say which user runs it, and the Docker image lacks the tool (42).** Run as root, the key became unreadable to the server, which then would not start. The doc now says both (`c89f490`).
- **A desktop restore left push on (42).** Every device in the snapshot kept getting notifications, including devices signed out or banned after it. Repaired in `5b266e6`.
- **The hosting page kept the owner's dead sign-in after a restore (42),** so its sign-in form stayed closed and invitations failed, and the new smoke step could not notice. Repaired in `5b266e6`; the smoke now restores through the page's own buttons. It was not run.
- **The record and the build disagreed about live checkpoints (42).** The record was amended (`3b91362`), and a test pins today's behaviour.
- **The replica doc dropped "keys" from its warning (43),** though the lane still copies the web-push private key and helper-node secrets; **another doc still said the lane copies the key**; and **the doc understated what a version mix stops** (upload copies stop too). All three repaired in `8c12489`.
- **The door lost the rate limit on secret guesses (44).** On the main listener these routes were throttled per caller; on the door they were not. Repaired in `f962f5d`, which put the same limit back; the later review found the limit itself protects little (see the door's row above), and its replacement is planned, not built.
- **Six operator tests ran without the restart worker startup always attaches (44),** so some of their checks passed for the wrong reason. Repaired in `c9b9826` (test only).
- **One stand-in program was still written in place (test race).** Repaired in `0656c4e`, with a check that catches the pattern.

As in earlier rounds, the repairs were not reviewed again.

#### Test results

- **Full `wabi-server` run after the repairs, at `4922d76`: 1599 passed, 12 failed, 12 skipped on purpose.** All 12 failures are the sandbox-only list. The run before, at `dd7342c`, had 1559 passed.
- **Repeat runs.** The 20 server test files the round touched, the server's unit tests and the `wabi-instance-snapshot` tests ran 3 times: 965 passed and 5 failed each time, with identical per-test results; the 5 are on the sandbox-only list. `wabi_sync_contract::health_probe_answers` passed every time. Before the race fix, 6 of 30 stress runs of `wabi_sync_contract` failed with "Text file busy"; after it, 0 of 30.
- **Frontend**, run once: `bun test --isolate src/lib` 3699 passed, 3 skipped, 1 failed and 1 error, both from the missing `xlsx` library in the sandbox. `bun run check`: only the 4 known `xlsx` errors. The locale check passes.
- **Desktop shell.** The builders ran the `hosting` tests with empty stand-ins for the bundled helper programs: 81 passed after `5b266e6`, and the 19 `hosting::archive` tests after `4922d76`. The final check could not build the desktop shell (a bundled helper program is missing in the sandbox), so the desktop tests were not run again after the last repair. `scripts/host-safety` passed (40, and the real-server restore test) when `9a5e52f` was built and was not run after the repairs.
- **Scripts.** `authority-backup-restore-smoke.mjs` and `stopped-core-rehearsal.mjs` passed when `e9c6e71` was built. `three-site-real-authority-smoke.mjs`, `inactive-live-rehearsal.mjs` and `desktop-host-native-smoke.mjs` were only syntax-checked.

Not run: the full-features build, the whole workspace, the licence check, `cargo fmt` (not installed for the pinned toolchain), and anything in a browser, on a real desktop, on a phone, in Docker or on a real server.

#### What is still visible or possible, and to whom

- **After any restore (42).** Bans, password and role changes, revoked invites and used recovery codes from after the backup come back as they were; repeat them. Bot keys revoked since work again: they are not signed with the key and the sign-out does not end them. The sign-out happens at the first start, not at restore time, and it also ends a sign-in made in that same second. Whoever holds an unchanged `WABI_JWT_KEY` or `JWT_SECRET` can still make new sign-ins. Reading the code, the sign-out also stops push to devices registered by earlier sign-ins on the command-line paths, as answer 12 built; no test checks that after a restore.
- **Restores that do not sign anyone out (42).** A backup restored with `cp` keeps every old sign-in until `rotate-signing-key` is run. A desktop data folder copied back by hand skips the desktop restore and keeps old sign-ins and push devices. Controlled moves and inactive live checkpoints keep their key on purpose.
- **Keys at rest.** The snapshot folders, the `before-restore-…` copy and every archive keep the old key and old push records, and whoever runs the machine can read them and the new key file. A crash during `rotate-signing-key` can leave a stray private temporary key file, which is never used.
- **The experimental copy (43).** It still receives the web-push private key and device push secrets, helper-node secrets and pairing tokens, recovery data and private records; whoever runs it can read them. A copy filled before this change keeps the old key until deleted by hand. A new main server facing an older copy stops copying both those files and uploads to it, and only logs a warning.
- **The console door (44).** Anyone who can run programs on the server machine and read its environment can use the commands. Anyone, an anonymous internet caller included, learns from the main port's 403 that the commands exist and which port the door uses. A server that already sets an operator secret but has no free 127.0.0.1:3091, or runs on 3091, no longer starts until `WABI_OPERATOR_PORT` is set; two instances with secrets on one machine need different ports. Scripts that call the main port get 403. Any local program that keeps sending requests to status, reset-owner or revoke-all, with or without the secret, turns you away from that command with 429 for as long as it keeps sending; the checkpoint routes have no rate limit, as before, so the secret can be guessed through them without limit. A fix is planned (tasks `r2-`), not built.
- **Whoever runs the machine** can read the logs, the database, the revocation entries and the sidecar files as before.

#### New questions for you from build round 8c3

1. Does a `wabi-sync` login (a Lore connect token) count among the sign-ins that "everyone is signed out" covers? As built: yes. If no, connect tokens go on the list of what comes back after a restore.
2. On servers that take their key from `.env`, should the server sign everyone out by itself on its first start after a restore? As built: yes, because your answer says everyone.
3. May the experimental checkpoint peers keep holding encrypted live archives that contain the sign-in key, which they cannot decrypt?
4. Remove the legacy `scripts/state-plane-restore.mjs`, which copies an old `data/` folder and `.env` back?

Before deploying, try with real machines:

- A snapshot restore in the real desktop app: read the confirm text, check you land on the sign-in form, sign in again, and turn notifications on again on a phone.
- A plain command-line restore and `rotate-signing-key` on a real server, including under Docker Compose with `JWT_SECRET` in `.env`: old sign-ins and `wabi-sync` logins should be refused after the first start, and the server should start (run the command as the data's owner).
- On a server with `WABI_OPERATOR_SECRET` set: restart, look for `Operator break-glass on 127.0.0.1:<port> (loopback only)` in the log, run `status` on port 3091 (inside the container with Docker), and check that `/api/operator/status` through your public address gets 403.

### Build round 8c4 (11 and 12 December)

Commits `c117b1e` to `e5af214`, interleaved with other sessions' commits that only record a review and queue tasks (`62ccc43`, `915902a`, `351c2a6`). This is 10 tasks of the build order's round 8c: the call relay you asked to have fixed first, and your answers on private access. **Nobody has tried any of this against a real coturn relay, with Docker, on Windows, with the real Tailcat program, on a real desktop, in a browser or on a second device, and no call was made between two networks.**

#### What you decided

Your answers as the plan records them (`docs/plans/2026-12-08-authorization-adjudication.md`):

- **Sixth reply, 13.** A guest or a bot may not register a private-access (Tailcat) device key: registered members only. The agent's choices: keys a guest or bot registered before the rule are left off too, without rewriting anything stored; a guest or bot gets no part of the connection-info answer; a key whose owner cannot be read is left off and checked again after a bounded delay; the admin panel says why a key is not accepted.
- **Seventh reply, P1.** A banned member's devices are cut off private access while the ban lasts ("ban + use their resources is on par stealing"). The plan adds switched-off accounts, never the owner's own devices, a cut as soon as the ban is saved, and a return without registering again.
- **Seventh reply, P2.** A guest who registers may take over their computer's key, on your condition: "make sure people can't get hijacked as a guest". The second reader found that a takeover would let one person claim another person's computer key, because the server only ever sees the public half of a key. So, under your condition, no takeover: one plain message, the same whoever holds the key, asks the person to have the owner or an admin forget the old key.
- **Ninth reply, F3.** "why is this even a thing fix it!": the setup scripts write the relay's secret under the names the relay and the server read, switch the relay on only at a public address and only when the script starts the relay, say at start whether it is on and why, and never change a value written by hand. The bundled relay first learns to refuse traffic into private and internal addresses.

#### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| **F3, the relay refuses private peers.** `turn-server/turnserver.conf.template` gains `no-multicast-peers`, `no-tcp-relay` and 13 `denied-peer-ip` ranges (private, CGNAT, link-local, loopback, multicast, Docker-internal and other reserved ranges). A new `.env` setting, `TURN_ALLOWED_PEER_IPS`, adds `allowed-peer-ip` lines for chosen private addresses or ranges; unset or blank means none. Any other value (a public address, loopback, a hostname, a range that is backwards, mixes families or crosses from one private block to another, an empty item, a control character) stops coturn with a message naming the setting, before the output file is opened, so the last good file stays. Only the coturn service in `docker-compose.yml` passes it on. This closes the first-pass hole execution-proxy#5 in the relay's configuration. Since build round 8c6 the template also refuses the same IPv4 ranges written as IPv6 (29 more lines, 42 in all; not the local NAT64 prefix), and the test checks every line the way coturn 4.6.2's source reads it (`883c351`, `bef8c22`). Since `50f8b97` (build round 8c6) the relay may also reach its own address, so calls where both people need it work; the entrypoint allows that one address only when it can see that the relay is alone in its container network. | `c117b1e`; build round 8c6 `883c351`, `bef8c22`, `b018f20`, `41c9c4b`, `50f8b97` | `turn_configuration_contract::coturn_relay_refuses_private_and_internal_peers_unless_listed` (reads the template and runs the entrypoint's own renderer); `::coturn_deny_check_bites`; `::coturn_model_matches_real_relay_runs`; `turn_configuration_contract::relay_to_relay_calls_work_on_the_docker_install` |
| **F3, `scripts/launch.sh`.** The `.env` it writes has `TURN_HMAC_KEY` (no longer `TURN_SHARED_SECRET` or `TURN_CREDENTIAL_TTL_SECONDS`). Before any compose command, it settles the relay lines: when this run starts coturn and `TURN_EXTERNAL_IP` is a public IP, it replaces an empty or placeholder `TURN_HMAC_KEY` and writes `WABI_TURN_ENABLED=true` and `WABI_TURN_URI=turn:<address>:3478`, marking its own switch with `LAUNCH_CALL_RELAY_SWITCH`; with 127.0.0.1 or a private address the relay stays off and it says so; on a run without coturn it pauses only its own switch. Since build round 8c6 its relay step checks every relay line before it writes one (`cdc3166`) and reads each line every way an env-file reader may (`deb0445`). It stops only on a relay line the server would refuse however Compose reads it (a switch that is not `true` or `false`, or the switch on with a missing or unparseable `WABI_TURN_URI` or an empty secret); for a line it cannot be sure of (a trailing comment, `export`, a `$`, a backslash, or since `a62e2b0` a no-break space at either end inside quotes or before a comment) it warns and lets the server decide. A `TURN_HMAC_KEY` line with a comment may reach coturn and the server as two different keys, so since `a62e2b0` the script does not switch the relay on from it and never calls it shared. Its stop and warning messages name the line and the reason, never the value (`5e9eefc`); before that commit a refused relay address was printed as written, which could show a login and password. Before the relay step it reads `.env` with bash, and a line bash cannot run stops it there, where bash's error may show part of that line. The "coturn would refuse" warning about a differing `WABI_TURN_SECRET` comes on a run that starts coturn and only when `WABI_TURN_URI` names this machine; a relay elsewhere must use the server's secret (`2108b6e`), and since `701e532` a relay at another IP address is named even when the secret line is one the script cannot be sure of. On an ordinary run it never changes `WABI_TURN_SECRET`, adds `TURN_HMAC_KEY` only when that line is missing or a placeholder, on a run with coturn, and deletes no line. The exception, in older code this round did not change: `launch.sh --reconfigure`, or a run when `.env` or `frontend/.env` is missing or empty, writes `.env` again from scratch and keeps no copy, before the relay step and with or without coturn. It drops the operator's relay lines (`WABI_TURN_ENABLED`, `WABI_TURN_URI`, `WABI_TURN_SECRET`, `LAUNCH_CALL_RELAY_SWITCH`) and generates a new `TURN_HMAC_KEY` and a new `JWT_SECRET`, which signs everyone out; `docs/deployment/TURN_SETUP.md` tells operators to copy `.env` first. `scripts/deploy-clean.sh` does not switch the server's call relay on and never changes `.env`; it names services that `docker-compose.yml` does not define (owner question N5, not built). Not merged, not deployed; nothing run against Docker, a real coturn or a real call. | `f37fcd7`; repair `00d2ebf`; build round 8c6 `5e9eefc`, `deb0445`, `cdc3166`, `2108b6e`, `50efa87`, repairs `a62e2b0`, `701e532`; docs `0175b24`, `25b2e7d` | `scripts/tests/test_setup_scripts_call_relay.py`, `LaunchShCallRelayTest` (runs the script's functions against a temporary `.env`; the URI cases are shared with a server parser test since `50efa87`) |
| **F3, `scripts/setup-forWindows.ps1`.** It writes `TURN_HMAC_KEY`, always writes `WABI_TURN_ENABLED` as true or false, true only when the relay was chosen and the address is a usable public IP, and writes `WABI_TURN_URI` only then; it prints one "Call relay: on/off" line. Since the repair it keeps `WABI_TURN_ENABLED`, `WABI_TURN_URI` and `WABI_TURN_SECRET` lines the operator wrote, marks its own values (`SETUP_WINDOWS_CALL_RELAY_SWITCH`, `SETUP_WINDOWS_CALL_RELAY_URI`), stops before writing when a kept line would stop the server, and keeps the relay off for an address not written in plain form (`8.8.8`, a single number, an IPv6 zone). It starts nothing: it prints a `--profile turn` command. | `b5edc54`; repair `8b41708` | `WindowsSetupCallRelayTest` in the same file (text checks only; PowerShell is not in CI). The repairer also ran the script under PowerShell 7.4.6 on Linux with a stand-in `docker` |
| **F3, the guide.** `docs/deployment/TURN_SETUP.md` gains "Installs made by the setup scripts" (what each script writes, ports 3478 and 49160-49200, how to check, the way back) and "Where the relay may send traffic" (the deny list and `TURN_ALLOWED_PEER_IPS`). | `75bd0f3`; repair `e898e33`; build round 8c6 `210cb60`, `00e1805`, `0175b24`, `a62e2b0`, `25b2e7d` | `CallRelayDocsTest` in the same file (text checks) |
| **13, the two routes.** `POST /api/addons/tailcat/keys` and `GET /api/addons/tailcat/connect` answer 403 "Private access is for registered members" first, before anything is stored or read, when the token says guest or bot, or when the account is password-less, a registered bot, missing or (since `e989145`) switched off; an account whose row cannot be read is still refused, with a server error (500) instead (agent's choice, `0071936`). An old test that pinned the opposite rule was replaced, as its commit says. | `f9c7749` | `tailcat_private_access_contract::private_access_refuses_guest_and_bot_auth_users` |
| **13, the listener.** Its allow list keeps a key only when its owner's account check accepts it: keys held by guests, bots and missing accounts are left off, older ones included; blocked devices are still worked out from every key; `keys.json` is never rewritten. `address_for` gives the address only to an accepted owner. The admin key views carry a new field, `ownerAccess`, saying why a key is or is not accepted; the web app's type gained it, no screen shows it. | `ae78dad` | `tailcat_owner_filter_contract::guest_bot_and_missing_account_keys_never_reach_the_listener`, `::connect_refuses_address_to_filtered_owner` |
| **13, an unreadable owner.** A key whose owner cannot be read is left off. The listener starts with the rest, the admin status says "Could not check the account for N device keys", and one background check runs again after 30 seconds, doubling up to 5 minutes, restarting the listener only when the list changes. Since the repair, when no key can be accepted at all, the listener stays off, the admin status names the failed check instead of telling you to register a device, and the listener's own retry (at most every 30 seconds) checks again. | `92ddd7b`; repair `69e3add` | `tailcat_owner_filter_contract::failed_owner_check_is_retried` (four runs) |
| **P1, the check.** The same check also refuses the devices of a server-banned account ("banned") and a switched-off account ("inactive"), never the owner's, and accepts them again when that ends. A new `recheck_key_owners` restarts the listener at most once, and only when its list changed. Channel bans, timeouts and IP bans do not count. | `e989145`; tests added in `c305aa4` | `tailcat_ban_cutoff_contract::banned_and_switched_off_devices_leave_the_listener_and_return_on_unban`, `::switching_the_owner_off_keeps_the_owners_devices_on_the_listener` |
| **P2.** Registering a key another account holds answers 409 with one text, byte for byte the same whether a member, a guest or a bot holds it and whether it is blocked: "This computer's key is already registered to another account on this server. Ask the server owner or an admin to forget the old key, then register again." It was 400 "Device key belongs to another member". Nothing is stored and the check itself is unchanged. | `06910fd` | `tailcat_private_access_contract::held_device_key_refusal_is_one_plain_conflict` |
| **Docs.** The Tailcat skill, the 2026-09-01 private-access plan and the Hermes handoff say registered members only, and since the repairs when a ban takes effect and what the add-on list still shows. | `e829f67`; repairs `389e846`, `e5af214` | none (wording) |

Each change of behaviour has a test that its builder saw fail on the old code, and the build records quote each failure; the docs tasks have text checks, which prove words are present, not that they are true. No WabiDB record, event or projection changed; `ownerAccess` exists only in HTTP answers. One setting was added, `TURN_ALLOWED_PEER_IPS`: unset means no private address is reachable through the relay, and a value it cannot accept stops coturn rather than open anything. Only whoever runs the machine can set it.

#### What was blocked, held or left out

- **P1 takes effect only when the listener starts.** Nothing calls the new check when a ban is saved or lifted, or an account is switched off or on. Task `p1-server-ban-and-lift-refresh-private-access` (round 8e) adds that; `p1-admin-key-list-says-banned-or-switched-off` and `p1-docs-ban-cuts-private-access` follow.
- **Screens.** The admin key list does not show `ownerAccess` (`q13b-admin-key-list-says-not-accepted`), the member card does not say "members only" (`q13b-member-card-says-members-only`), and the desktop card's display of the 409 is a later P2 task.
- **H4**, whether the relay and the server should refuse the placeholder secret from `.env.example`, still waits for you; nothing was built for it.
- **The Windows script does not start the relay**, so it does not meet "only when the script itself starts the relay"; this is a new question below. It also does not check the shape of a hand-written `WABI_TURN_URI`, as `launch.sh` now does.

#### What review found, and what was repaired

Independent AI reviewers read each commit, and a sweep read the code afresh. 13 problems went to a second AI reader: 11 were confirmed and 2 judged not a problem. None was rated a blocker.

- **`launch.sh` said the relay was on with a broken secret (F3).** With the operator's own `WABI_TURN_SECRET` different from `TURN_HMAC_KEY`, it printed that the two share a key, while coturn would refuse every relay password. Repaired in `00d2ebf`: a warning, and "set on, but calls cannot use it until those two secrets match".
- **`launch.sh` let through a relay address the server refuses (F3),** such as `http://x/y`, so the server would loop on restart under compose. Repaired in `00d2ebf` with the server's own rules; one value in the repair's first list was wrong and was caught by compiling the server's parser.
- **The Windows script overwrote relay lines the operator wrote (F3),** against "a value written by hand is never changed", so its own advice to set `WABI_TURN_ENABLED=false` was undone by the next run. Repaired in `8b41708`.
- **The Windows script accepted shorthand addresses (F3).** `8.8.8` switched the relay on while coturn refused that address; `2001:db8::1%5` wrote a URI that stops the server. Repaired in `8b41708`.
- **The guide said the Windows script starts coturn, and its way back did not stick (F3).** Repaired in `e898e33`; the paused-switch exception of `launch.sh` is now written down.
- **When no key's owner could be read, the admin was told to register a device (13).** Repaired in `69e3add`.
- **No test covered a switched-off member coming back, or a switched-off owner (P1).** The code was right; tests added in `c305aa4`.
- **A doc credited the 409 to the wrong commits (13, P2)**, repaired in `389e846`; **the skill said a ban cuts private access without saying it waits for the next listener start**, and **the docs said guests and bots learn nothing about private access, while the add-on list still tells them whether it is on** (the sweep), both repaired in `e5af214`.
- **Judged not a problem:** that nothing tested the "account cannot be read" path (a later commit in the round tests it), and that the task asked for a different message when every owner is unreadable (it did not; the repair above changed the message anyway, on another reviewer's confirmed point).

Reviewer notes not sent to repair: on the paused-to-on path `launch.sh` can write `WABI_TURN_ENABLED=true` and then stop on a missing URI, leaving a `.env` the server refuses until it is fixed; the Windows script counts IPv6 `::/8` addresses as public; a narrow race can end the background re-check while a new listener still has unread owners; a re-check landing just after a key change can restart the listener twice; the 30-second, doubling and 5-minute timings are not tested. As in earlier rounds, the repairs were not reviewed again.

#### Test results

- **Full `wabi-server` run after the repairs, at `e5af214`: 1606 passed, 12 failed, 12 skipped on purpose.** All 12 failures are the sandbox-only list. The run before, at `4922d76`, had 1599 passed.
- **Repeat runs.** The six touched server test files, the add-on's 8 unit tests and `scripts/tests` ran 3 times: identical results, no failures; `scripts/tests` had 114 tests OK each time.
- **Frontend**, run once (one type file changed): `bun test --isolate src/lib` 3699 passed, 3 skipped, 1 failed and 1 error, both from the missing `xlsx` library in the sandbox. `bun run check`: only the 4 known `xlsx` errors. The locale check passes.
- **Not run:** the full-features build, the whole workspace, `shellcheck` (not installed), `cargo fmt` (not installed for the pinned toolchain), Windows PowerShell 5.1, Docker, coturn and the real Tailcat program.

#### What is still visible or possible, and to whom

- **The relay (F3).** Anyone given a relay password (members, guests where guests are on, or someone with a stolen sign-in) can still relay traffic to public addresses; that is what a relay is for. Passwords still last 24 hours. Addresses listed in `TURN_ALLOWED_PEER_IPS` are reachable again, and listing all of 172.16-172.31 reopens Docker's internal network. Whoever runs the machine can read `TURN_HMAC_KEY` in `.env`. Not proven here: that this coturn version accepts the new lines, that `allowed-peer-ip` wins over `denied-peer-ip`, that a real allocation to a LAN address is refused, and that calls still work behind a home router that does not loop traffic back. Coturn installed by hand is unchanged until its operator copies the lines. Since `50f8b97` the relay may also reach its own address, so calls where both people need it work, but only when the bundled relay can see it is alone in its container network; otherwise those calls are refused and `docker logs` says why. Not proven with a real call. With host networking or coturn installed by hand, allowing the machine's own LAN address would open every program on the machine that receives UDP, so the guide says not to.
- **The scripts (F3).** On Windows, if the stack is started without `--profile turn`, the server hands out passwords for a relay that is not running. A public address behind carrier-grade NAT still switches the relay on although nobody can reach it; the printed line names the ports. On `launch.sh`, after a run without coturn has paused its own switch, the next run that starts coturn switches the relay back on even if you left `false` in place (since `cdc3166`, only when `WABI_TURN_URI` is accepted and the secret is set); delete `LAUNCH_CALL_RELAY_SWITCH` to stop that. Installs written by `b5edc54` before its repair have an unmarked switch, which later runs keep as yours.
- **Private access (13, P1, P2).** Refused keys stay in `keys.json`; admins see them with an `ownerAccess` reason, and whoever runs the machine can read them. A guest connected at the upgrade keeps the tunnel until the listener next starts. A member banned while the listener runs keeps the private connection until it next restarts (sign-in still refuses them). If an account cannot be read, its devices stay off, possibly your own, until a re-check succeeds. A re-check that changes the list restarts the listener, which drops everyone's open private connection for a moment. Any signed-in account, guests and bots included, still sees in the add-on list whether private access is on. Any registered member who tries a public key learns that some account holds it, not which; an outside script that checked for 400 now gets 409. The private connection is transport only; the sign-in still decides what anyone sees.

#### New questions for you from build round 8c4

The sweep raised four questions. Nothing was changed for them:

1. May guests and bots keep seeing in the add-on list whether private access is on, or should that be hidden from them too?
2. Should the bundled relay also refuse this machine's own public address? (Corrected in the plan as N2 on 12 December: refusing it is what broke calls where both people need the relay. Build round 8c6 built the recommended side, (a), in `50f8b97`: the relay may reach its own address when it can see it is alone in its network. You have not answered; see [build round 8c6](#build-round-8c6-12-december).)
3. On Windows, should the relay be on whenever it is chosen in the script, even though the script only prints the start command and never starts coturn itself?
4. Should a ban that runs out, or a hand edit of the ban list, bring a device back on private access at once, or only at the next listener start?

Before deploying, try with real machines:

- Recreate coturn with the new template and read `docker logs wabi-coturn`; try a relay allocation to an address on your own network (it should be refused) and a call between two networks (it should connect through the relay, also behind a home router).
- Run `scripts/launch.sh` on a test machine with and without the coturn profile, and `scripts/setup-forWindows.ps1` on a Windows PC, then start the stack with the printed command; check `GET /api/media/runtime` and `chrome://webrtc-internals` as `TURN_SETUP.md` describes.
- Open the desktop app's private access as a member, as a guest (the status check now fails), and with a computer whose key another account holds (read the message); ban a member whose device is connected, and check when it is cut off.

### Build round 8c5 (12 December)

Commits `b868f94` to `05f76c7`, interleaved with other sessions' commits that only record reviews and plans (`dc0d1ab`, `48ae716`, `7b19eca`). This is 10 tasks of the build order's round 8c: the restore guide's step 7, the six operator-door tasks the review of round 8c3's repairs left, and your sixth reply's answers 14 and 16. **Nobody has tried any of this on a real server, in Docker, with rootless Podman, with a real relay, in a browser, on a phone or on a second device.**

#### What you decided

Your answers as the plan records them (`docs/plans/2026-12-08-authorization-adjudication.md`):

- **42.** Everyone is signed out after an older backup is restored. This round only repaired the guide an operator follows to do that.
- **44.** Left to the agent's judgement: the emergency console commands get their own local-only door, and the build must not leave you without a working recovery path. The agent's plan after the last review: the door loses its rate limit and relies on a long random secret. **T2**, whether a weak secret warns or refuses the start, is still with you; the recommended side, warn, was built.
- **Sixth reply, 14.** (a): the call relay's host and port are hidden until sign-in. The agent's note: anything the sign-in screen needs from that route stays public.
- **Sixth reply, 16.** Left to the agent. The agent's choice: a guest gets relay addresses for a media room only in a channel that guest can open, as for voice channels. It can be reversed.

#### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| **42, the restore guide.** Both places in `BACKUP_AND_RECOVERY.md` that build `wabi-instance-snapshot` now run `mkdir -p frontend/build` first and name the toolchain (Rust 1.93 from `rust-toolchain.toml`, `pkg-config`, `libssl-dev`), with a build inside `docker.io/library/rust:1.93` for an operator without Rust. Step 7 has a Docker line and a rootless Podman line (`podman unshare`). After a run as root it says to `chown -R` the whole restored data directory, changing a root-owned `wabidb/.lock`'s owner and never removing it. A new paragraph says an archive taken before the restored copy's first start carries the sign-out marker, and that the marker must not be deleted to get past a refused start. `SELF-HOST-GUIDE.md` gives the first-start sign-out as the reason Lore connect tokens stop working. | `b868f94` | `scripts/tests/test_restore_guide_contract.py` (text checks; it reads the toolchain and image from their files). Proven once by hand: in a fresh clone, `cargo check` of the tool failed without `frontend/build` and passed with it |
| **44, a bad port value and the main port's refusal.** A `WABI_OPERATOR_PORT` value that is not valid text now refuses the start when a secret is set (before, it counted as unset and the door opened on 3091). The main listener's 403 now reads "Operator commands are served only on this machine's operator door; see the break-glass operator section of docs/SECURITY-MODEL.md": no port, no setting name, nothing about whether a door is open. | `86b6f82`; the record corrected in `5e98ab8` | `startup::operator_door_tests::operator_door_plan_refuses_a_port_that_is_not_text`; `operator_door_contract::main_router_refusal_names_no_port`, `::operator_port_that_is_not_text_refuses_to_start` (starts the real binary) |
| **44, a weak secret warns.** A secret shorter than 24 characters, one of the docs' example values, a value in angle brackets or one starting with `REPLACE_ME` still opens the door. The server warns once at start, and every door status reply carries `secretWarning`; the value is never printed. Since the repair the warning also goes to stderr, so it shows in `docker logs`, and a secret no client can send in the header (a character outside visible ASCII, a space or tab at either end) gets its own warning that the door can never be opened. | `173a5ad`; repairs `77cea49`, `05f76c7` | `operator_door_contract::weak_operator_secret_starts_and_warns` (the real binary, three secrets; log file, stderr and status reply); `api::operator` unit tests `operator_secret_weakness_flags_short_and_example_values`, `operator_secret_weakness_flags_secrets_that_cannot_be_sent` |
| **44, no rate limit on the door.** Every caller of the door is 127.0.0.1, so a limit cannot tell you from a guesser; with the limit, any local program could keep your right secret answered with 429. Wrong secrets get 403, never 429, and the right secret is answered after a flood. | `e849838`; repair `94360bb` (test only) | `operator_door_contract::operator_door_never_turns_the_right_secret_away` (120 wrong requests on status, checkpoints, reset-owner and revoke-all; the test was renamed from `operator_door_rate_limits_repeated_secret_attempts` and now asserts the new rule) |
| **44, refusals say what happened.** A wrong or missing secret gets "Wrong or missing operator secret. Send the value of WABI_OPERATOR_SECRET from this server's settings in the x-operator-secret header."; a forwarded or non-loopback request gets "Operator commands must come straight from a program on this machine, not through a proxy, tunnel or forwarder." Reset-owner checks the secret before it reads the body (a caller without the secret gets 403 where it got 422; with the secret, a bad body gets 400), and since the repair so does starting a peer verification. Any other path on the door answers 404 with a sentence. | `845ed6a`; repair `65e043f` | `operator_door_contract::operator_door_refusals_say_what_happened`; `authz_default_deny_contract` (reset-owner's special entry removed, so the stricter default rule covers it) |
| **44, a fixed timeout.** Status, reset-owner and revoke-all get 30 seconds whatever `WABI_HTTP_TIMEOUT_SECS` says; before, a value of 0 made reset-owner answer 408 on the door. A command cut off answers 408 and says part of it may already be done. The checkpoint routes keep their own deadlines. | `47bc989` | `operator_door_timeout_contract.rs` (3 tests, one on a paused clock, one with the setting at 0) |
| **44, the docs.** `SECURITY-MODEL.md` section 7, `OPERATOR_CHECKPOINT_CONTROL.md`, `INSTALL.md` and `.env.example` say the door has no rate limit and why, ask for at least 24 random characters (`openssl rand -hex 32`), say the server checks length and example values, not randomness, and give the Docker step; the documented commands are unchanged. | `1fcedd2` | `scripts/tests/test_operator_door_docs.py` (text checks) |
| **Sixth reply, 14.** `GET /api/media/runtime` still answers 200 to everyone and says whether the relay is set up and uses TLS, but gives `turn.server` and `turn.port` only to a signed-in member or guest who is not a bot; anonymous callers, bots and bad tokens get null. The sign-in screen needs nothing from this route. The operator docs say an anonymous `curl` now shows both as null. | `fa4ca3e`; docs `b256e6b` | `turn_configuration_contract::runtime_names_the_relay_address_only_to_signed_in_people`; one existing test now expects null for a caller who is not signed in |
| **Sixth reply, 16.** Nothing changed in the code: all four media-room routes already check channel access for every channel kind. A test now pins it for Text, Forum and Announcement channels: a guest in the channel gets the room and its helper address; a guest not in it, below its role gate, banned from it while still a member (since the repair), or removed from it gets 403 with no address; in a group the guest is not in, reading a room looks like a room that does not exist. | `7f60476`, recorded in `9f0512b`; repair `88922b8` (test and record) | `media_helper_address_contract::guest_media_rooms_follow_channel_access_for_every_channel_kind` (seen failing with the access check, and with the ban check, switched off for a moment) |

Each change of behaviour has a test that its builder saw fail on the old code, and the build records quote each failure; the docs tasks have text checks, which prove words are present, not that they are true or clear. Answer 16's test passes on the old code as well, because nothing changed; it was seen failing only with a check switched off for a moment. No WabiDB record, event or projection changed, and no setting was added. One existing setting stopped reaching the door: `WABI_HTTP_TIMEOUT_SECS` still sets the main listener's timeout.

Existing tests that were changed, and how:

- The door's rate-limit test now asserts the opposite rule, as the plan said: wrong secrets get 403, never 429, and the right secret is answered at once. It was renamed, not deleted.
- The default-deny test no longer lets reset-owner answer 422 to a caller with no credential; it must now answer 401 or 403.
- One relay test now expects the host and port to be null for a caller who is not signed in, and checks the host is not in the answer.
- The constant holding the main port's refusal text follows the new text, so every assertion that checked it still does.

#### What was blocked, held or left out

- **T2, refusing to start on a weak secret,** is not built; it waits for you.
- **The Docker image still does not contain `wabi-instance-snapshot`** (question R5, not answered); the guide tells a Docker operator how to build it.
- **Not tried:** rootless Podman (not in the sandbox), the build inside `rust:1.93`, and a release build of the tool; only `cargo check` was run. A tool built inside that image may not run on an older host; the guide says to run it inside the same image then.

#### What review found, and what was repaired

Independent AI reviewers read each commit, and a sweep read the code afresh. 8 problems went to a second AI reader: 7 were confirmed and 1 judged not a problem. None was rated a blocker.

- **The record still said the main port's 403 names the door's port (44).** Repaired in `5e98ab8`.
- **The weak-secret warning was almost silent on Docker (44).** The server writes its log only to a file under `WABI_LOG_DIR`, which the shipped compose file does not mount, so the warning never reached `docker logs` and was lost with the container. Repaired in `77cea49`: the same text also goes to stderr, never the value.
- **The no-throttle test proved half its title (44).** It never flooded revoke-all, so its closing revoke-all check passed on the old code too. Repaired in `94360bb` (test only); with the old limit put back for a moment, it fails on revoke-all and on status.
- **Starting a peer verification still read its body before the secret (44),** so a caller without the secret got the framework's rejection text, naming the expected fields, instead of the new 403. Repaired in `65e043f`. A caller with the right secret and a bad body still gets that framework text, on purpose, because an existing test pins its 422.
- **The guest test never banned a guest who stays a member (16).** Repaired in `88922b8` (test only).
- **The record still said answers 14 and 16 were not built.** Repaired in `88922b8`.
- **A secret that can never be sent opened a door nobody can use, with no warning (44; the sweep).** A secret with an accented letter, an emoji, a control character, or a space at either end never matches, because such a header is dropped or trimmed, yet the server logged the door as open. Older than this round; the round's new check then said nothing was wrong. Repaired in `05f76c7` with its own warning; the comparison itself is unchanged.
- **Judged not a problem:** that the relay test never tries a signed-out or banned token. The sign-in check that runs before the handler already refuses those, so the suggested case would not test anything more.

Reviewer notes not sent to repair: a wrong method on a door route still gets 405 with an empty body; the paused-clock test does not show how long durable writes take on your disk. As in earlier rounds, the repairs were not reviewed again.

#### Test results

- **Full `wabi-server` run after the repairs, on the code of `05f76c7`: 1617 passed, 13 failed, 12 skipped on purpose.** Twelve failures are the sandbox-only list. The thirteenth, `realtime_security_contract::closing_breakouts_needs_to_outrank_every_occupant_and_creator`, failed once with "socket transport timed out" while its file ran under load, and passed 5 of 5 runs alone; its source did not change in the round. It looks like a timing failure under load, not a logic failure; that is not proven, and the full run was not repeated. The run before, at `e5af214`, had 1606 passed.
- **Repeat runs.** The seven touched server test files, the server's unit tests and `scripts/tests` ran 3 times with identical results: the unit tests 670 passed and 4 failed, `recovery_peer_operator_contract` 3 passed and 1 failed (all five on the sandbox-only list), every other file passed, and `scripts/tests` had 134 tests OK.
- **Frontend and desktop shell:** not changed in this round, so not run.
- **Not run:** the full-features build, the whole workspace, `cargo fmt` (not installed for the pinned toolchain), Docker, Podman and a real relay.

#### What is still visible or possible, and to whom

- **The restore guide (42).** Its Podman line was checked only by reading `docker-compose.yml`. You still have to restore a copy on real Docker and Podman, follow step 7, start the server and sign in.
- **The console door (44).** Anyone who can run programs on the server machine and read its environment can use the commands. Any program on the machine can guess the secret through any door route as fast as the machine allows (through the checkpoint routes that was so before), so only a long random secret protects the door; the server checks length and example values, not randomness, so a long but guessable secret gets no warning. A local program can flood the door and use CPU, but can no longer make the right secret wait. A weak or unsendable secret only warns; with an unsendable one every command gets 403 until it is replaced. The warning reaches stderr and the log file, which whoever runs the machine can read; `secretWarning` reaches only callers who already know the secret. A local program that reaches the door learns from its refusals that it is the operator door and the names of the setting and header; a caller with the right secret learns what body reset-owner expects. Anyone, an anonymous internet caller included, still learns from the main port's 403 that `/api/operator` routes exist on that server, but no longer the port or whether a door is open. The door's 30 seconds cannot be changed: an install that set `WABI_HTTP_TIMEOUT_SECS` below 30 now waits up to 30 seconds there, one above 30 is cut off at 30, and a command cut off may be partly done.
- **The call relay (14).** Every signed-in member and guest still gets the host and port; guests with no condition about rooms (the choice for 8). Anyone who has app files built with `VITE_TURN_SERVER` set has it, which the setup scripts still write. Whoever runs the machine reads it in the configuration. Anonymous callers and bots still learn whether the relay is set up and whether it uses TLS. A browser tab that signs out keeps its last answer in memory until the next check. Behind an Anchor, the answer depends on the Authorization header being forwarded; that path was not checked.
- **Media rooms (16).** Nothing changed: a guest gets a media room and its helper address in any channel they can open, of any kind.

#### New questions for you from build round 8c5

The sweep raised three questions. Nothing was changed for them except the warning in `05f76c7`:

1. A secret that can never be sent in the header: only warn, as built, or refuse to start? Recommended: warn.
2. May the documented Docker status command gain `--content-on-error`, so Docker operators see the door's new refusal texts? That changes one line the docs keep word for word.
3. Should the documented commands stop putting the secret on the command line, where other users on the machine can read it in the process list? Recommended: yes, through a header file or standard input, in a later docs task.

Before deploying, try with real machines:

- Restore a copy on real Docker and on rootless Podman following step 7 of the restore guide, start the server and sign in.
- Set a short `WABI_OPERATOR_SECRET`, start the server, and look for the warning in `docker logs` (or the terminal) and for `secretWarning` in the status reply; then replace it with `openssl rand -hex 32` and check the warning is gone.
- On the door, send many wrong secrets from one terminal while running `status` with the right secret from another; it should answer at once.
- On a server with the relay switched on, check `GET /api/media/runtime` without a sign-in (host and port null) and with one, then make a call through the relay as a member and as a guest.

### Build round 8c6 (12 December)

Commits `087bd9c` to `25b2e7d`, with no other session's commits in between. This is 13 tasks at the front of the build order's round 8c: the test that timed out in round 8c5's full run, the call relay's deny list in its IPv6 spellings, the repair for calls where both people need the relay, and six `scripts/launch.sh` tasks planned after the review of round 8c4's repairs. **Nobody has tried any of this with Docker, with coturn in a container, with a real call, in a browser, on a phone or on a second device.** One builder started a real coturn 4.6.1 outside the repository on the rendered template, on a scratch port; that run shows coturn reads the new lines, not that a real allocation is refused.

#### What you decided

Your answers as the plan records them (`docs/plans/2026-12-08-authorization-adjudication.md`):

- **Ninth reply, F3.** "why is this even a thing fix it!": the setup scripts switch the relay on properly, never change a value written by hand, and the bundled relay refuses traffic into private and internal addresses. This round repairs what the review of round 8c4's repairs found in that work, under the plan's rules for the scripts: a script stops only on a relay line the server would refuse however the line is read, warns when it cannot be sure, and never prints a secret or a relay address that may hold a login.
- **N2, not answered by you.** The deny list built in round 8c4 refused, by accident, calls where both people can only connect through the relay. That fault exists on this branch only and is the kind you said to fix under F3, so the repair follows the recommended (a): the relay may reach its own address, and nothing else that was refused. You have not chosen between (a) and (b). Nothing is built for (b), and the task for it is held.
- **N5 and N7, not answered by you.** Only wording was written for them: `TURN_SETUP.md` says `scripts/deploy-clean.sh` does not switch the relay on (N5), and that the local NAT64 prefix is not refused (N7). Their tasks are held.
- **The timed-out test.** The task was to find the cause, change test code only, and stop if the server was at fault.

#### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| **The test that timed out in round 8c5.** The cause was the test, not a missing event: a socket test's long poll had its own 3-second limit, and creating breakout rooms makes about fourteen durable writes in a row while it holds the membership write gate. Under disk load (two cores, several copies of the test file, writers forcing data to disk) one wait took up to 2.65 seconds in the builder's runs and more than 3 seconds once. The test's wait for an event now has one 10-second limit over the whole wait, still at most 20 polls; sending keeps its 3-second limit. Since the repair, the five other hand-written waits in the same file use the same limit. Test code only. | `087bd9c`; repair `db21568` | `realtime_security_contract::an_event_that_arrives_after_a_slow_handler_is_still_received` and `::a_reorder_answer_after_a_slow_handler_is_still_received` (each holds the membership gate for 4 seconds; both failed with "socket transport timed out" before the change), `::an_event_that_never_comes_fails_at_the_deadline` (a missing event still fails). Under the load that reproduced the failure, the whole file passed 16 of 16 runs; with the server changed for a moment to let a lower rank close breakouts, the breakout test failed as it should |
| **F3, the deny-list test reads every line.** The old test required 8 of the 13 deny lines. It now requires the exact list, in order, and checks each line the way coturn 4.6.2's source reads it: both ends parse as IP addresses of one family, start before end, no all-zero IPv6 bound, an IPv6 range is one block, and no line covers a public test address. It checks the template and the rendered file. Test code only. | `883c351` | `turn_configuration_contract::coturn_deny_check_bites` (four broken copies, each failing for its own reason), `::coturn_relay_refuses_private_and_internal_peers_unless_listed` |
| **F3, the IPv6 spellings.** `turn-server/turnserver.conf.template` gains 29 `denied-peer-ip` lines: the same private and internal IPv4 ranges written as IPv4-mapped IPv6 (10), with the NAT64 prefix `64:ff9b::/96` (10), and as IPv4-compatible IPv6 (9, none for 0/8, because coturn reads an all-zero bound as no bound). 42 deny lines in all. No line refuses a public address in any spelling. The local NAT64 prefix `64:ff9b:1::/48` is not covered (N7). | `bef8c22` | the same relay test, which now requires every IPv4 deny line to have its IPv6 twins and checks that six IPv6 spellings of private, loopback and cloud-metadata addresses are refused. A scratch run of coturn 4.6.1 outside the repository logged 42 "Black listing" lines and no "Wrong address" |
| **F3, `TURN_ALLOWED_PEER_IPS` keeps refusing IPv6 spellings of IPv4 addresses.** The renderer already refused them; six such values are now pinned. Recorded as not needed: no code changed. | `b018f20` | the same relay test. With the renderer widened for one run, it failed with "must be refused" |
| **N2, calls where both people need the relay.** coturn turns a peer equal to its own public address into its own private address before it checks the deny list; inside Docker that is a private bridge address the list refuses. `turn-server/docker-entrypoint.sh` now passes `/proc` to the renderer, which adds one `allowed-peer-ip` line for the relay's own container address, and only when `/proc` shows exactly one address outside loopback and nothing else listening on TCP or receiving on UDP outside loopback. In any other case, or with an IPv6 public address, it adds nothing, writes a line to `docker logs` that these calls will be refused and why, and coturn still starts. The test's model of coturn's address mapping came first. | `41c9c4b` (test model); `50f8b97` | `turn_configuration_contract::coturn_model_matches_real_relay_runs` (the model matches four cases run with a real coturn 4.6.1; with the mapping step removed for a moment it fails), `::relay_to_relay_calls_work_on_the_docker_install` (the accepted case, seven strict cases, and this machine's own `/proc`, which takes the strict path) |
| **F3, the guide.** `docs/deployment/TURN_SETUP.md` says the relay refuses the IPv6 spellings and not the local NAT64 prefix, that the relay has no routable IPv6 address on the default Docker network, how to check after recreating coturn (a call between two networks first, then both `docker logs` and the log files under `/var/log/turnserver`), and when calls where both people need the relay are allowed or refused. It tells operators not to allow the machine's own LAN address with host networking or a hand-installed coturn. | `210cb60`, `00e1805` | `CallRelayDocsTest::test_peer_section_names_ipv6_forms_and_log_file`, `::test_peer_section_says_relay_to_relay_allowed_only_for_own_address` (text checks) |
| **F3, `launch.sh` prints no refused value.** When it refuses `WABI_TURN_URI` or `WABI_TURN_ENABLED` it names the line, its number and a fixed reason, never the value. Before, `turn:login:password@host` was printed as written. | `5e9eefc` | `LaunchShCallRelayTest::test_refused_relay_line_never_repeats_its_value`, `::test_refused_relay_uri_names_the_line_in_force` |
| **F3, `launch.sh` reads relay lines every way an env-file reader may.** It reads each relay line with and without quotes, a trailing comment and a carriage return. When those readings could end differently, or the line has `export`, `$`, a backquote, a backslash or a character that is not printable ASCII at either end of a reading, it cannot be sure of the line: it warns, naming only the key, writes no relay switch or address, and lets the server decide. Since the repair, a no-break space inside quotes or before a comment counts too, a placeholder `TURN_HMAC_KEY` followed by a comment is replaced again, and a `TURN_HMAC_KEY` line with a comment is never called shared with coturn and does not let the script switch the relay on. | `deb0445`; repair `a62e2b0` | `LaunchShCallRelayTest::test_relay_lines_are_read_like_an_env_file`, `::test_bash_value_is_one_of_the_readings`, `::test_placeholder_secret_with_a_comment_is_replaced`, `::test_key_with_a_comment_is_not_called_shared` |
| **F3, `launch.sh` checks before it writes.** The relay step plans first and writes only when it will not stop: the key, then the address, then its marker, `WABI_TURN_ENABLED=true` last. The paused path switches back on only with an accepted `WABI_TURN_URI` and a set secret; otherwise it leaves the relay off and names the three lines to delete. An all-zero IPv6 `TURN_EXTERNAL_IP` keeps the relay off. The step now runs before the script's first `upsert_env_file_key` write to `.env`. | `cdc3166` | seven new tests in `LaunchShCallRelayTest`, among them `test_relay_stop_writes_nothing` and `test_every_partial_write_is_accepted_by_the_server` (the script cut off after each write leaves a `.env` the server accepts) |
| **F3, an outside relay's secret.** When `WABI_TURN_URI` names another IP address, one line says the coturn this run started is not that relay and that relay must use the server's secret; it no longer says "Remove WABI_TURN_SECRET". A host name gets "if" wording. Since the repair the line is printed even when the secret line is one launch.sh cannot be sure of. | `2108b6e`; repair `701e532` | `LaunchShCallRelayTest::test_outside_relay_with_its_own_secret_is_not_told_to_change_it`, `::test_outside_relay_is_named_even_when_the_secret_line_is_uncertain` |
| **F3, one list of relay address cases.** The 20 accepted and 47 refused `WABI_TURN_URI` values the shell test uses moved, unchanged, into `scripts/tests/fixtures/turn_uris.json`, and a server unit test checks the server's parser against the same file. Test code only. | `50efa87` | `config::turn_tests::turn_uri_fixture_matches_the_parser` (moving one value to the wrong list made it fail) |
| **F3, the docs say what `launch.sh` does now.** `TURN_SETUP.md`, the F3 rows of this report and of the plan: when it stops or warns, that bash reads `.env` first and its error may show part of a line, when the "coturn would refuse" warning appears, and that `scripts/deploy-clean.sh` does not switch the relay on. Since the repair they also say that `launch.sh --reconfigure`, or a run when `.env` or `frontend/.env` is missing or empty, writes `.env` again from scratch, keeps no copy, drops the relay lines you wrote and makes a new `TURN_HMAC_KEY` and a new `JWT_SECRET`, which signs everyone out. That rewrite is older than this work and was not changed. | `0175b24`; repair `25b2e7d` | `CallRelayDocsTest::test_docs_say_when_launch_sh_stops_or_warns`, `::test_docs_say_deploy_clean_does_not_set_up_the_relay`, `::test_audit_report_does_not_claim_launch_never_prints_a_secret`, `::test_docs_name_the_rewrite_from_scratch` (text checks) |

Each change of behaviour has a test that its builder saw fail on the old code, and the build records quote each failure. Three tests pin behaviour that was already right and were seen failing only with the code changed for a moment: the allowed-peer test (`b018f20`), the coturn model (`41c9c4b`) and the shared address list (`50efa87`). The docs tasks have text checks, which prove words are present, not that they are true or clear. No WabiDB record, event or projection changed, no setting was added and no screen text changed. The code that changed outside tests is `turn-server/turnserver.conf.template`, `turn-server/docker-entrypoint.sh` and `scripts/launch.sh`.

Existing tests that were changed, and how:

- The deny-list check that named 8 lines became an exact check of all 42; it accepts nothing the old one refused.
- The socket test's event wait: a missing event now fails after 10 seconds, not 3, with "no <name> event within 10s". Its 20-poll cap and every assertion are unchanged.
- Two `launch.sh` tests expect the new wording: the refused-URI test also checks the line number and that the raw value is absent, and the other-IP test checks the merged line that still names both addresses. Both still check the exit code and an unchanged `.env`.
- The shell test's address lists are read from the shared file; the values and assertions are unchanged.

#### What was blocked, held or left out

- **N2 (b)**, refusing these calls by an operator's choice, is not built; its task is held for your answer.
- **`scripts/deploy-clean.sh`** is unchanged; three tasks wait for your answer to N5.
- **The local NAT64 prefix** is not refused; one task waits for your answer to N7.
- **`launch.sh` keeping a copy of `.env` before `--reconfigure` rewrites it** is not built and is not yet a task; only the docs say so.
- **`scripts/setup-forWindows.ps1` and private access.** Their repair tasks come next in round 8c and were not built in this round, so the sentences the plan lists as untrue for the Windows script stay untrue.
- **Breakout creation is slow under disk load.** The task allowed test changes only, so the fourteen writes in a row under the membership gate were recorded and not changed. Copies of the socket test client with the 3-second limit in other test files were left as they are.
- The interim docs task that would have said these calls are refused until the repair was not built, as planned: the repair followed in the same round.

#### What review found, and what was repaired

Independent AI reviewers read each commit, and a sweep read the round's whole diff. 5 problems went to a second AI reader, and all 5 were confirmed. None was rated a blocker; the sweep found none to fix.

- **Three more waits in the same test file kept the 3-second limit** (the timed-out test). The waits for a channel reorder, a parent change and another answer still used the old per-poll limit, and the reorder takes the same write gate. Repaired in `db21568`, which found two more such waits; all five now use the 10-second limit over the whole wait.
- **`launch.sh` stopped an install the server would start** (reading like Compose, #1). A no-break space inside quotes or before a comment was read as certain and refused, while the server trims it and starts. Repaired in `a62e2b0`.
- **A placeholder `TURN_HMAC_KEY` followed by a comment was no longer replaced, and a key with a comment was called shared** (reading like Compose, #2). The script switched the relay on, then a later check stopped the run after `.env` had changed; and coturn and the server may read such a line as two different keys. Repaired in `a62e2b0`.
- **The warning about a relay elsewhere was lost when the secret line was uncertain** (the outside-relay wording). Repaired in `701e532`.
- **The docs said `launch.sh` never deletes a line and never changes `WABI_TURN_SECRET`**, which is untrue for `--reconfigure` and for a run with `frontend/.env` missing. Repaired in `25b2e7d`, docs only.

Reviewer notes not sent to repair: the deny-list check has one branch no test reaches, and the renderer can write `allowed-peer-ip` lines that check would refuse; the allowed-peer test checks only that the refusal names the setting, not its words; one sentence in the guide's IPv6 paragraph says a little more than the configuration shows; some `launch.sh` refusal reasons can mislead and two are untested; for one value in the shared list the server test does not check what the shell test checks; the IPv4-compatible spelling of 0/8 has no line (coturn cannot read one). As in earlier rounds, the repairs were not reviewed again.

#### Test results

- **Full `wabi-server` run after the repairs, at `25b2e7d`: 1625 passed, 12 failed, 12 skipped on purpose.** All 12 failures are the sandbox-only list. `closing_breakouts_needs_to_outrank_every_occupant_and_creator`, which timed out in round 8c5's run, passed. The run before, on the code of `05f76c7`, had 1617 passed and 13 failed.
- **Repeat runs.** `realtime_security_contract` (80 passed), `turn_configuration_contract` (11 passed), the server's relay unit tests (5 passed), `scripts/tests` (155 tests OK) and the call-relay test file alone (63 tests OK) ran 3 times each with identical per-test results and no failure.
- **Frontend and desktop shell:** not changed in this round, so not run.
- **Not run:** the full-features build, the whole workspace, `shellcheck` (not installed), `cargo fmt` for the pinned toolchain (not installed), Docker, coturn in a container, Compose's own reading of `.env`, and a real `launch.sh` run.

#### What is still visible or possible, and to whom

- **The relay.** Anyone given a relay password (members, guests where guests are on, someone with a stolen sign-in) can now send UDP through the relay to the relay's own container address, on any port. In the Compose install only coturn listens there (3478 and 49160-49200), and only when the entrypoint saw that the relay is alone. That check is a reading of `/proc` at start: a program started later in the same network namespace, or a host-networked machine with one IPv4 address and no listeners at start, would be reachable too. A relay container on more than one network stays strict, so those calls are refused there, and `docker logs` says why. Every other private, internal, loopback and metadata address stays refused. The IPv6 lines change nothing on the default Compose network, which gives the relay no routable IPv6 address; an operator who relays to their own private IPv4 through a mapped or NAT64 address loses that path and can reopen it only by editing the template. Whoever runs the machine reads the relay's configuration and logs.
- **`launch.sh`.** On a run that succeeds it prints the relay address it accepted (an accepted address cannot hold a login) and `TURN_EXTERNAL_IP`. Its warnings name a key, never its value, so whoever reads the terminal or a CI log learns which relay line is uncertain. Bash's own error can still show part of a `.env` line it cannot run. A run at an older commit may already have printed a value into a terminal or log; nothing here can remove that. Anyone who can read `.env` reads every secret in it. `--reconfigure`, or a run with `frontend/.env` missing, still deletes hand-written lines with no copy and signs everyone out; the docs now say so. Stops that come after the relay step (`validate_security_config`, the profile lock, the tunnel-token check) leave relay lines the server accepts in `.env`. A run cut off between the marker and `WABI_TURN_ENABLED=true` leaves the relay off, and the next run reports it as off. A `TURN_HMAC_KEY` line with a comment, next to a `WABI_TURN_ENABLED=true` you wrote, stays on with a warning.
- **Breakouts.** Creating breakout rooms waits for about fourteen durable writes in a row under the membership write gate; on a slow disk everyone who creates them waits seconds. Nothing changed for users in this round.

#### New questions for you from build round 8c6

The sweep raised three questions. Nothing was changed for them:

1. N2 again: do you accept (a), as built in `50f8b97`, or should the held task for (b) be built?
2. (E1 in the plan.) When `launch.sh` fills in an empty `TURN_HMAC_KEY`, may it also overwrite earlier unused `TURN_HMAC_KEY` lines in `.env`, or should it keep a dated copy of `.env` first?
3. (E2 in the plan.) Should `launch.sh`'s first run without a `wabi.config` file default to the authority mode and the Rust runtime? The sweep reports that it stops today with "Invalid WABI_MODE: normal"; no second reader checked that.

Before deploying, try with real machines:

- On a test machine, recreate coturn and follow the check in `TURN_SETUP.md`: the entrypoint's line in `docker logs` that says whether calls where both people need the relay are allowed, a `White listing` line naming the same address, a call between two phones on mobile data from different carriers with one set to direct only, both log places for `Black listing`, `Wrong address` and `denied in the range`, and a relay allocation to an address on your own network (refused). Tell the agents where the `Black listing` lines appeared.
- On a copy of an install, run `scripts/launch.sh` with and without coturn, with a relay line that has a trailing comment, and compare with what `docker compose config` shows. Copy `.env` before trying `--reconfigure`.

### Build round 8c8 (13 December)

Commit `7fd1833` on the branch, then the records commit. A new session took the paused build order's round 8c where round 8c7 stopped. Five tasks: the `scripts/deploy-clean.sh` repair, coturn starting as the relay guide says, the `lore:file-changed` record, the call relay's rules in one file, and corrected sentences in the documents. **Nobody has tried any of this with Docker, with a real coturn, with Compose's own reading of `.env`, in a browser, on a phone, on Windows or on a second device.** They were built without an independent review. The review of pull request 435 read them on 13 December, and what it confirmed was repaired on 22 December, on the branch only.

**A note on commits in build round 8c8.** The commits of this round were replayed when the working environment re-grafted the branch between sessions, so the four short hashes once written here (`8dc1186`, `282c074`, `a648ccc`, `ba5da94`) no longer name objects in the repository. The work they describe is present in the branch's history and in the files themselves; only the hashes moved. The round's work is in one commit, `7fd1833`. A reader who needs the per-task split should read the files the task names.

#### What you decided

- **N5, `scripts/deploy-clean.sh`** (thirteenth reply, 12 December): answer (a). The script updates the server and never edits `.env`. It starts the relay when the server will use it, or when it cannot be sure. All three released tasks are built.
- **Ninth reply, F3**, for the relay rules: the setup scripts must share one reading of a relay line, so the two scripts cannot disagree about what the server will do.

#### What was built

| What changed | Commits | Test that holds it |
|---|---|---|
| **`scripts/deploy-clean.sh` names the service the compose file has.** It asked compose to recreate `backend` and `frontend`, which `docker-compose.yml` no longer defines; under `set -e` the run stopped there, halfway through a deployment. It now recreates `wabi-server` only. `TURN_SETUP.md` no longer says the script names a service the file does not define. | `7fd1833` | `test_deploy_clean_call_relay.py::DeployCleanServiceTest`, which reads the compose file and every service the script names |
| **The `lore:file-changed` record told the wrong story.** `broadcast-check.json` said a lore file change reaches nobody. `emit_lore_file_changed` (`core/crates/wabi-server/src/api/lore.rs`) reaches the channel's members through presence and channel access, and the owner and admins who opened the channel. Six sentences corrected in place. | `7fd1833` | `test_broadcast_check_lore_record.py`, which pins the audience and refuses the three old sentences |
| **F3, the relay rules in one file.** The reader that knows how Docker Compose, docker-compose v1 and podman-compose may read an `.env` line, the address check that mirrors `TurnEndpoint::parse`, and the host test for `TURN_EXTERNAL_IP` were nested inside `settle_call_relay_env`, where `deploy-clean.sh` could not reach them. They live in `scripts/lib/call-relay.sh` now, beside `container-runtime.sh`; `launch.sh` sources it before anything runs and stops, before writing anything, if the file is missing. The library writes nothing and starts nothing. It adds `call_relay_verdict`, which answers what the server will do with the relay lines in a named `.env`: `CALL_RELAY_STATE` (on, off, refused or uncertain), `CALL_RELAY_REASON` (never holding a relay value, because a URI may carry a login), `CALL_RELAY_WHERE` (here, elsewhere or unknown) and `CALL_RELAY_COTURN` (use, skip or unsure). The step that writes `.env` stays in `launch.sh`, with the step that starts coturn. `settle_call_relay_env` is 410 lines instead of 712 and every `[launch]` message is unchanged. | `7fd1833` | `test_setup_scripts_call_relay.py::CallRelayLibraryTest` (the interface exists, the library writes nothing, `launch.sh` stops when it is missing, the verdict's nine cases, no value in the reason, and `.env`'s bytes and mtime unchanged), and the 67 existing relay tests, unchanged, now running against the library |
| **F3, `scripts/deploy-clean.sh` starts coturn when the server uses it, or when it cannot be sure.** It reads the `.env` beside the first compose file through `call_relay_verdict`, prints one line at start saying whether the relay is on and why, and by default starts or updates coturn only when the verdict says this machine's coturn will serve the server. It never writes `.env`. When it cannot be sure — a relay line Compose may read more than one way, or a `TURN_HMAC_KEY` set in the shell it runs in that differs from the `.env` line, which Compose gives coturn first (`docker-compose.yml:169`) — it keeps the older behaviour and says why. An empty secret, which coturn exits on at once, starts nothing. `--turn-profile` starts coturn even when the relay will not use it, with a warning, except with an empty secret; `--no-turn-profile` never starts it. A coturn left from an earlier run is named with the command that stops it; the script never stops it itself. Since the repairs of 22 December (`0404f65`, `1947675`, `3eca588`) it leaves coturn out only for a reason it is certain of; a private, tailnet or host-name address starts it with a warning. | `7fd1833` | `test_deploy_clean_call_relay.py::DeployCleanCallRelayTest`, whose cases run the real script in a temporary install with a stand-in `docker` that records its arguments: (a) off, (c) a differing secret, (d) another machine, (e) a refused line that warns and still updates the server, (f) and (g) the two switches, (h) a line it cannot be sure of, plus the shell secret, the empty secret, the missing `.env`, the stop advice and a check that no relay value is ever printed |
| **The documents said what the scripts used to do.** Sentences in `docs/deployment/TURN_SETUP.md`, `docs/deployment/INSTALL.md`, `docs/PROJECT_STATUS.md`, the plan's F3 row, this report, the hardening backlog (both files) and `.agents/skills/wabi-deploy/SKILL.md` described behaviour that changed under them, or repeated a count that later rounds made wrong. Each was replaced; the test names the old sentence. Nothing claims the relay was tried against a real coturn or on Windows. | `7fd1833` | `scripts/tests/test_relay_docs_true_words.py`: all eight of its tests fail against the documents as they were at HEAD and pass against these |

#### How this was checked beyond its own tests

- The old nested reader and the new library were given the same 29 `.env` shapes — plain, CRLF, quoted, `export`, `$`, backslash, no-break space, spaces around `=`, duplicate lines, and the relay address cases. No reading, certainty or verdict differed.
- Every branch of `call_relay_verdict` was run with a value that must never be printed; the reason never held one.
- The library was sourced under `set -eu`, twice, with no `.env`, and with a directory in place of a file. It stops on none of them.
- The two libraries' names were compared: no clash with `container-runtime.sh`.

#### What was not done

- **Independent review, and the second reader for each problem.** Not possible in this session, for all five tasks. The review of pull request 435 read them afterwards.
- **Docker, a real coturn, a real `.env` read by Compose.** Nothing here was run against them. Everything is bash against stand-in commands and a temporary directory.
- The record for `f3c-launch-relay-rules-in-one-file` says a host-name `WABI_TURN_URI` with the same secret counts as `use`, because the operator's own name for this machine is the common case. `launch.sh`'s own warning says it cannot tell, and says so when such an address is in use. The library follows the record; the two wordings disagree and that is written down rather than hidden.

### Build round 8d, parts 1 to 3 (13 December)

Three tasks of round 8d, all in the Media Node program. They are about LiveKit removal (S1 and L1). LiveKit support is experimental and off by default. **Nobody has run any of it against a real LiveKit server.** They were built without an independent review. The review of pull request 435 read them on 13 December, and what it confirmed was repaired on 22 December, on the branch only. The table says what the repaired program does where that differs. The Wabi server sends these jobs since 22 December, on the branch only.

| What changed | Commit | Test that holds it |
|---|---|---|
| **A shared Media Node could act in another community's rooms.** A node may be paired by several Wabi servers, but `mint_token` and `update_participant_permissions` accepted any `externalRoomName`; the only check was that the job named this node. So one Wabi server's people could be handed a join token for, or have their grants changed in, another community's room. The node now rebuilds the name the server builds (`wabi-<tenant>-<roomId>`, `media/mod.rs:318-349`) from the job's own `tenantNamespace` and `roomId` and refuses anything else, including in `activate_room` when the name is given. The first community a pairing serves is saved in `pairings.json`; a later, different one is refused with a message telling the node operator what to clear. Refusals name the Authority, never the room, which may identify someone. | `d99e3e1` | `test_wabi_media_node.py::test_room_admin_refuses_other_community_rooms` (both routes), `::test_a_pairing_stays_bound_to_the_first_community`, `::test_tenant_namespace_matches_the_server_rule` (the literals of the server's own test, and nine hand-written ones; nothing compares it with the server's code). The existing `permission_payload` fixture gained `tenantNamespace`, so its name is the server's own form; no assertion was removed or weakened |
| **The Media Node had no way to take people out of a call.** The node refused a removal job as unsupported. It now takes people out of a LiveKit room: by exact identity, by sign-in tag whatever the join time, and by whole account or everyone only for people who joined at or before the cut-off. Every field is checked before one request is made, each room passes `_require_own_room`, and removals run on their own worker, so a slow LiveKit call never delays a join token (as repaired, 1024 jobs can wait). A 404 counts as already gone and a 500 fails the job. The node watches at most 1024 per room and looks again every 10 to 30 seconds, for one hour or until 12 minutes after a device last came back, and removes someone again if they return. Two mistakes found while writing it were fixed and their tests fail without the fix: "everyone" matched identities that are not `user:` accounts, and any 16-hex segment counted as a sign-in tag instead of only `:signin:<tag>:`. | `4d6fb16` | `test_wabi_media_node.py`: a LiveKit stand-in answering ListRooms, ListParticipants and RemoveParticipant, and 13 new cases, including the 3-second removal that must not delay a join token reported within one second, re-removal at +31 seconds but not +3601, bad shapes refused before any request, and the refusal of another community's room. **Nobody has run this against a real LiveKit server.** The answer shapes were first written from memory; since 22 December they follow LiveKit's own generated code (`dd261f4`), and an answer the node does not understand fails the job |
| **The Media Node had no way to take one account out of named rooms.** `remove_room_participants` now runs on the same worker: a kick or ban removes the listed identities whatever their join time and the whole account only when it joined by the cut-off, a kick spares a device Wabi has since admitted, a ban does not, and a release sends no LiveKit request and lifts that account's bans in those rooms. A kick is watched for one hour, a ban for one hour or until 12 minutes after a device last came back. As repaired, the marks for this are kept for two hours and five minutes from when the node records them, not from a time the job names; the release case caught a stale cut-off erasing a release. | `812d2b3` | `test_wabi_media_node.py::MediaNodeRoomRemovalTests`: 8 cases covering the record's (a) to (h). Reverting the release rule and the mint mark each fails a test. **No real LiveKit server** |

The rest of round 8d (48 tasks) is not built.

### The work of 22 December

This report does not describe it task by task. [The handover](../plans/2026-12-12-authorization-build-handover.md#4-what-is-built) lists it: the repairs of the set-up scripts and the Media Node, the server's half of the LiveKit removal, human spaces, and the repairs from the browser walkthrough. AI reviewers read it. All of it is on the branch only.

## What is still open, and what this audit does not show

This section lists what is left. When this was written, everything in this report was on a branch only. Since 22 December the branch up to `f07d419` is merged and live (see the table at the top). "Fixed on the branch" means a commit and a test exist, nothing more.

The audit was run by AI agents. Independent AI agents read the fixes a second time. No human security reviewer has checked any of it. The tests ran in a sandbox. In that sandbox 12 tests always fail for known reasons that have nothing to do with this work (see `.agents/skills/wabi-run-tests/SKILL.md`). Nobody has looked at any screen in a real browser or on a real device.

Items that later commits on the branch closed are left out below. Three examples. With the "Admins can act on other admins" switch off (the default), a non-owner admin can no longer demote another admin through the "assign role" event (`6ee22b3`); with it on, that is allowed on purpose. Game moves now reach the other players (`2dfe9f9`). The desktop app no longer trusts the developer web address in release builds (`15f5852`). Items closed on 10 December are described in [After the report: the round of 10 December](#after-the-report-the-round-of-10-december), and what was built for your answers in the sections after it.

### Before any deploy

These checks need a real browser, a real terminal or real devices. Only you can do them. None of them has been done.

- [ ] **A real call between two devices.** Ring, then accept. Check that the call connects only after accepting. Also try: joining a listen-only voice room, a member who is timed out in a voice room, and a group call where one member is banned from the group. The tests only checked the messages the server sends to set up a call (called "signalling"), not real audio.
- [ ] **The admin password reset screen.** It now asks the admin for their own password first. Check the error when that password is wrong. Check that Reset is hidden on other admins' rows. After a failed reset, the dialog keeps the new password and clears only the admin's own password; decide if that is what you want.
- [ ] **The terminal client's admin reset command** (`c7a4122`), in a real terminal.
- [ ] **Dragging channels that have breakout rooms**. A refused move should snap back. Non-admins are still offered some drags that the server refuses.
- [ ] **The browser smoke script** `frontend/scripts/workspace-browser-smoke.mjs` against a release build. By default it starts `target/release/wabi-server`. It also runs the admin reset checks in `frontend/scripts/admin-actions-browser-checks.mjs`. The script was changed (`470bc67`) but was only syntax-checked, never run.
- [ ] **The "Admins can act on other admins" switch under Admin > Roles.** As owner: turn it on (it asks for your password) and off (it does not). As a second admin: it should show but be disabled. Check the user menus with the switch on and off. Check the layout in light mode, dark mode and on a narrow screen.
- [ ] **Web screens changed by the fixes.** The album delete menu in DMs. Which messages count as "your own" for editing. Presence (online status) right after connecting, especially for Invisible accounts. The donation and places requests, which now send your sign-in. Edit and delete undo when the server refuses.
- [ ] **Web screens changed by the rank rule** (the rule that staff act only on a lower rank). Admin controls hidden on admin rows for non-owners (admin workspace, user list, user popout, user menus). The clear-history button, now owner-only. Messages shown when a pin or an emoji delete is refused. Forum buttons and refusal reasons. Message delete buttons. Go board refusal wording. The Storage Center revoke button. Service-role checkboxes. The error when deleting a DM is refused. Voice kick and drag controls.
- [ ] **A guest uploading a profile picture** now sees "Guests cannot upload profile pictures" instead of "Internal server error".
- [ ] **The screens and machines changed by build round 8b1.** The password prompt when making an admin (Admin > Users, the member list, a member's popout); connecting an AI app to a Project against a real server; a Project's Assistant view as a guest; the refusal a server-muted member sees when sharing a screen in a voice room; a server and a blob-cache helper machine updated together; your own bot scripts, which need a password proof now; and, if you run the experimental LiveKit build, a call as a member and as a guest. See the list at the end of [build round 8b1](#build-round-8b1-10-december).
- [ ] **The screens and machines changed by build round 8b2.** The add-on, Lore and payment buttons in a fresh load and after a long idle; `wabi-sync login` and `status`; posting in an Announcement channel as a member and as a moderator; and the desktop app's private access on each desktop system you use. See the list at the end of [build round 8b2](#build-round-8b2-11-december).
- [ ] **The screens changed by build round 8c1.** The login screen and the first-run setup screen with guests off; turning guests on in Settings › Admin › Who can join; Admin > Storage as an admin outside a private chat; and the sidebar after deleting a folder with "keep channels". See the list at the end of [build round 8c1](#build-round-8c1-11-december).
- [ ] **The screens and devices changed by build round 8c2.** Closing guest access with a guest signed in; reopening a deleted DM after its messages expired; push on a real phone after a ban, a staff reset and sign-everyone-out; sign-out of one sign-in with two tabs and a second device; your own password change after more than 15 minutes; a look-alike rename in the web app; and the terminal client's logout and server switch. See the list at the end of [build round 8c2](#build-round-8c2-11-december).
- [ ] **The restores and the console door changed by build round 8c3.** A restore in the real desktop app; a command-line restore and `rotate-signing-key` on a real server and under Docker Compose with the key in `.env`; and the console door on port 3091 with the 403 through your public address. See the list at the end of [build round 8c3](#build-round-8c3-11-december).
- [ ] **The call relay and private access changed by build round 8c4.** Recreating coturn with the new template and reading its log; a relay allocation to a LAN address (refused) and a call between two networks; `scripts/launch.sh` and `scripts/setup-forWindows.ps1` on test machines; the desktop app's private access as a member, as a guest and with a key another account holds; and a ban while a device is connected. See the list at the end of [build round 8c4](#build-round-8c4-11-and-12-december).
- [ ] **The restore guide, the console door and the relay address changed by build round 8c5.** A restore on real Docker and on rootless Podman following step 7; the weak-secret warning in `docker logs` and in the status reply; `status` with the right secret while another terminal floods the door with wrong ones; and `GET /api/media/runtime` with and without a sign-in on a server with the relay on, then a call through the relay as a member and as a guest. See [build round 8c5](#build-round-8c5-12-december).
- [ ] **The call relay and `launch.sh` changed by build round 8c6.** Recreating coturn and following the check in `TURN_SETUP.md` (the entrypoint's line in `docker logs`, a call between two phones on mobile data with one set to direct only, both log places, an allocation to your own network); and `scripts/launch.sh` on a copy of an install, with a relay line that has a comment, compared with `docker compose config`. See the list at the end of [build round 8c6](#build-round-8c6-12-december).
- [ ] **A real desktop release build.** The test that the release build does not trust `http://localhost:5173` was run only in a debug-style build with debug checks off. CI (the automatic checks that run on every push) runs it only in a debug build, where that address is expected (`.github/workflows/build.yml` line 183).

### Known gaps that are not fixed

**Confirmed holes that are still open or only partly fixed**

These are the most serious open items. Each was confirmed by a second AI reader. The TURN relay reaching the private network (execution-proxy#5) left this table in build round 8c4, when its fix landed on the branch (`c117b1e`, not tried against a real relay).

| Hole | Severity | State | Where it is described |
|---|---|---|---|
| Screen share and peer-to-peer group calls skip timeout and listen-only (rest-socket-parity#8) | medium | Open, no fix. Since `0b8f9bc` a server-muted member cannot start a screen share in a voice room (your answer 20); timeout, deafen and listen-only are still not checked there | First pass, calls and voice |
| LiveKit keeps people who lost access (revocation-lifecycle#7) | low | Partly fixed since 22 December, on the branch only; not tried against a real LiveKit server | First pass, calls and voice |
| Bot storing server-readable Lore files in DMs (bot-reach#8) | low | Open, no fix | First pass, bots |
| Local-network route ignores what a helper offers (L20) | low | Open, no fix | First pass, hosting |
| Detached Lore project history still reachable (execution-proxy#2) | medium | Partly fixed; owner question 35 | First pass, Lore |
| Signed Lore download link after "sign out everywhere" (L15) | low | Partly fixed; since 10 December the link is tied to its file revision (`8ed7a81`) | First pass, Lore |
| A mute does not stop every kind of posting (policy-bypass#2) | low | Partly fixed; owner question 13 | First pass and later rounds |
| Lore writes already waiting still land after a ban (gap-guard-to-commit-atomicity#2) | low | Partly fixed | Later rounds |
| Copied handles: existing clashes, and an invitation spent by a rename at the same moment (gap-name-canonicalisation#1) | medium | Fixed for new accounts only; the sign-up race was fixed on 10 December | Later rounds |
| Look-alike names (gap-name-canonicalisation#2) | low | Partly fixed; new look-alike names refused since build round 8c2 (owner question 9), existing clashes stay | Later rounds |
| Flooding the recovery link (gap-consensus-recovery-transport#1) | low | Partly fixed | Later rounds |

**Other gaps**

These are gaps the agents found and left. They are grouped by area. "Recorded in" names where the gap is written down. Owner question numbers 1 to 45 refer to the open questions in `docs/audits/evidence/2026-12-authz/results/owner-questions.json`; question 46 is in this report only.

**Staff powers and the rank rule**

| What is open | Why it is open | Recorded in |
|---|---|---|
| Any admin can delete a whole community channel with everyone's messages in it, including channels the owner or another admin created. Deleting a voice room this way also deletes breakout rooms that a higher rank created, which the breakout close event now refuses. A second reader agreed the code behaves this way, but marked it "not a problem" for the commit under review, because it had been parked as an owner question. Rule 7 of the rank rule (an action that hits everyone at once is owner-only) was judged to settle it, but no fix was made. `delete_channel` in `core/crates/wabi-server/src/api/channels.rs` still checks only "is admin". | Sent to the fix list, then never built. | `review.json` (rank-socket-breakout-close#1); `rank-map.json` (critic-missing#1); `owner-questions.json` (merged into another item and never asked) |
| If an account's stored role record is damaged and cannot be read, most checks treat it as "no role". Only the staff rank checks now treat it as "unknown, so refuse" (`c424480`). | Changing the general admin check touches much more code. | `fix-results.json` (repairs after the rank-rule changes) |
| Several other rank checks read the target's rank and then act without a lock in between: boosters, upload revoke in admin, Server Center reaction roles and reports, Tailcat keys. A role change in that short moment could slip through. Only the member-roles path was moved under a lock (`bc95055`). | Each needs its own reproduction. Not checked one by one. | `fix-results.json` (repairs after the rank-rule changes) |
| When a report's status changes, the subject's account number is converted with a plain cast (`as i64`). A number above the largest signed 64-bit value would turn negative and skip the rank check. No real account number is that large. | The fix instructions specified the cast. | `fix-results.json`; `core/crates/wabi-server/src/api/server_center.rs` |
| A non-owner admin can still rename a custom service role that you or another admin belong to. The admin screen still offers member checkboxes the server refuses. The "widen" guard may refuse more than needed. | Rename judged harmless; the screen lacks members' ranks. | `fix-results.json` (repairs after the rank-rule changes) |
| An admin who is not the owner can never lift a block on their own Tailcat device key, even one they placed. The server does not store who placed a key block. Any member can still register a new key, which starts allowed. | Storing "who placed it" is a change to saved data. | `fix-results.json`; `core/crates/wabi-server/src/api/tailcat.rs` |

**Bots**

| What is open | Why it is open | Recorded in |
|---|---|---|
| No test covers a bot whose stored role is Moderator getting Lore admin rights. Only a stored Admin role is tested. | Left as optional. | `fix-results.json` |
| The live-connection (socket) profile writer has no bot refusal. Names such as "everyone", "here" or "all" are not reserved. The bot trigger is not limited to the bot's fixed handle. | Optional hardening. | `core/crates/wabi-server/src/socketio/presence.rs` |
| The bot-access list still shows an old "may post unprompted" exception in a DM or group as on, though it no longer does anything (`d5b8a3c`). | A display choice. | `core/crates/wabi-server/src/api/bots.rs` |
| Renaming yourself to the reserved bot name over the live connection uses the same check as the web route, but no test covers that path. | No separate test was written. | `fix-results.json` |

**Accounts and names**

| What is open | Why it is open | Recorded in |
|---|---|---|
| If you register without choosing a handle (the short @name), the default handle is your name in lowercase. It is checked for clashes but not for the handle format. | Noted, not changed. | `core/crates/wabi-server/src/api/auth.rs` |
| New names are checked against a hand-written list of invisible characters, not a full Unicode check. | A full check needs a new library. | `core/crates/wabi-server/src/api/user.rs` |
| Renaming an existing account does not wait for an invited sign-up to take its name, so a rename at that exact moment can still use up the invitation. Other sign-ups, guest joins and new bots wait since 10 December (`b197c77`, `6fa96ca`). | Renames were left out of the fix. | `core/crates/wabi-server/src/api/auth.rs` |
| A name clash answers 400 in one check and 409 in another. | Not unified. | `fix-results.json` |
| Guest accounts are saved as "registered" in the database, so every check must find guests another way. | Changing it changes saved data. | `fix-results.json` |
| A test helper (`mark_verified_for_tests` in `core/crates/wabi-server/src/api/steam.rs`) is built into the real server program. It cannot be reached over the web. | Left for you to decide. | `fix-results.json` |

**Albums (needs a change to saved data)**

| What is open | Why it is open | Recorded in |
|---|---|---|
| The server does not store who added an album item. A member who adds someone else's chat picture cannot take it out again. The person adding also decides who the item is attributed to. A partial guard exists (`8b45f73`). | A versioned change to a saved record, and your approval. Owner question 31. | `core/crates/wabi-server/src/api/albums.rs`; plan doc |

**Voice, calls and recording**

| What is open | Why it is open | Recorded in |
|---|---|---|
| The server accepts a "direct call" recording scope with no direct call. (Telling everyone when a recording stops or changes scope was fixed on 10 December, `08679f4` and `c853892`.) | Not part of the 10 December fix. | `core/crates/wabi-server/src/socketio/media_reactions_signaling.rs` |
| If a room is made listen-only after someone joined, their speaking mode is checked against their old entry. | Marked optional. | `core/crates/wabi-server/src/socketio/voice_channels.rs` |
| After a timeout is lifted, a member who joined while timed out can speak only after their app re-sends its mode. A moved member's voice admission stays tied to the old room. Members admitted under a listen-only rule are skipped by moderator moves. | Marked optional or older than the audit. | `fix-results.json` |
| A loop of channels saved by the older code stays saved. New loops are refused since 10 December (`b3d892f`, `158e929`, `9d6f712`), and eviction stops safely on an old one (`32b75fc`). | Not part of the fix. | `core/crates/wabi-server/src/socketio/channel_ops.rs` |
| Every refused voice move gets the same error text, so it does not say why. | Cosmetic. | `core/crates/wabi-server/src/socketio/breakout_ops.rs` |
| When a voice room is deleted with people in it, the leave notices go to nobody. The access check on every roster update has not been measured on a large server. | A side effect, and an unmeasured cost. | `fix-results.json` |
| Removing one member from a channel (a ban or eviction) deletes that channel's whole game for every player. | Would change behaviour, not just tighten it. | `core/crates/wabi-server/src/socketio/shared.rs` |
| A banned member's own web app does not end its group call. The server has already removed them. The phone-notification function does no access check itself; the chat send path filters first. | Older behaviour and optional client hardening. | `frontend/src/lib/socketConnectionCore.ts` |
| After a channel ban in a DM or group, three spots still use the full member list: the "DM deleted" notice, the retention-change notice and the group details. They carry only small facts, not messages. No test covers them. | The fixer was told to leave them. The first two were checked in the code. | `fix-results.json` (revocation-lifecycle#1) |
| The web app's direct-call offer handler checks the route plan, not whether a direct call is current. The server already refuses offers before a call is accepted. | Only the server change was asked for. | `frontend/src/lib/calling_impl_core.ts` |
| A voice mute placed by a previous owner counts as non-owner, so a peer admin can lift it; nothing tests this. An expired old restriction still blocks placing a new one. A strict branch of the voice rank helper is never called. | Untested or harmless over-refusal. | `core/crates/wabi-server/src/socketio/voice_moderation.rs` |
| The recovery link between experimental backup peers can still be starved by someone reopening idle connections. The fix raises the cost (`3835e8d`, `add4812`) but does not remove it. Accepting only enrolled peers' addresses was not built and needs a deployment choice from you. | Optional in the fix instructions. | `core/crates/wabi-consensus/src/transport/server.rs` |

**Messages, mutes and channel content**

| What is open | Why it is open | Recorded in |
|---|---|---|
| A send over the web API checks a channel mute before waiting for the channel lock, but not again after. A mute that lands mid-send can be missed. | A narrow timing gap, marked optional. | `core/crates/wabi-server/src/api/messages.rs` |
| Shared notes in DMs and groups skip the automatic word filters. | A wider follow-up. | `core/crates/wabi-server/src/api/conversation_notes.rs` |
| In community channels, any participant can change the tags or category of someone else's forum post. Text and title are protected. | Kept on purpose as a member feature; no rule decided for tags. | `core/crates/wabi-server/src/api/forum.rs` |
| Three live notices still go to every connected socket: channel reorder, channel deletion and channel access policy. They carry only ids and positions, but can show that a role-locked room exists. | Needs per-recipient lists. | `core/crates/wabi-server/src/socketio/channel_ops.rs`; `api/channels.rs`; `api/server_center.rs` |
| The web app still shows guests actions the server refuses: reactions, whiteboard images and fonts. A guest who reacted before the fix cannot remove that reaction. | Needs wider UI work; no reliable guest flag. | `fix-results.json` |
| Two old badge functions send changes without listening for a refusal. Nothing calls them today. | Unrelated edit avoided. | `frontend/src/lib/presenceStore.ts` |

**Lore**

| What is open | Why it is open | Recorded in |
|---|---|---|
| A Lore download link signed before "sign out everywhere" keeps working until it expires (at most one hour), unless the person is banned. (Since 10 December the signature covers the file revision, `8ed7a81`.) | Tying the link to the session would put session ids into links that proxies log. | `core/crates/wabi-server/src/api/lore.rs` |
| A member timed out in a channel can still create and revoke Lore connect tokens there. No test covers a member who has not accepted the server rules writing to Lore. | Not in the task. | `core/crates/wabi-server/src/api/lore.rs` |
| Promoting a revoked upload to a path that already exists shows "file exists", not "not found". A plain (not encrypted) chat message can still reference a revoked upload. The optional symlink hardening was not added. | Minor follow-ups. | `core/crates/wabi-server/src/api/lore.rs` |
| If someone is banned while their Lore promote runs, the chat announcement is skipped but the Lore commit still goes through. | Needs a change in the Lore addon. | `fix-results.json` |
| When a channel creates a Lore project, a failure to save the project record is ignored silently. | Optional. | `core/crates/wabi-server/src/api/channels.rs` |

**Uploads, projects and backups**

| What is open | Why it is open | Recorded in |
|---|---|---|
| In some places two checks guard one action, and the tests would not notice if one were removed: finishing an upload, the branding upload's check after the body is read, project assistant runs and cards for outsiders, closing a media room. (The branding check before the body is pinned since `5b65d09` by `branding_upload_refuses_a_non_admin_before_reading_the_body`.) | No test pins each check alone. | `round6-tests.json` |
| The project-run check has a second timeout check that can never be reached. | Harmless. | `core/crates/wabi-server/src/api/project_runs.rs` |
| A backup snapshot from a helper machine is written to disk before the storage layer's own check. The early handler check is the only guard; a test now pins it. Standby is experimental, not a production backup path. | Observation only. | `core/crates/wabi-server/src/api/standby.rs` |
| File conversion by a guest has no test of its own. Only presentations do. | Not in the task. | `round6-tests.json` |
| Until a person saves their profile again, their own profile-media settings (`GET /api/user/profile-media`) still show them a banner or overlay address planted before `9c7bdc0`. It is no longer sent to anyone else. | Left by the repair `af0eaec`. | `core/crates/wabi-server/src/api/user.rs` |
| Five member screens post to the branding upload (`POST /api/upload`), which only admins may use, so they fail for every member who is not an admin: the gallery (`frontend/src/lib/galleryStore.ts`), adding an album item (`frontend/src/lib/components/media-albums/mediaAlbumUpload.ts`), the album announcement (`frontend/src/lib/components/MessageList.svelte`), game screenshots (`frontend/src/lib/gameScreenshotPipe.ts`) and map images (`frontend/src/lib/addons/server-map/MapWorkspace.svelte`). The refusal is older than the audit; since `5b65d09` it answers 403 instead of 500, and the refusal text no longer names branding (`member_refusal_on_simple_upload_does_not_name_branding` in `emoji_upload_contract.rs`). The fix record's note that "the branding upload is reached only from admin UI" is wrong. | Owner decision: move these screens to the attachment (resumable) upload or the profile-media upload, or give `/api/upload` a member upload kind. | `core/crates/wabi-server/src/api/upload.rs`; `fix-results.json` (client impact of `5b65d09`) |

**Tests and test reliability**

| What is open | Why it is open | Recorded in |
|---|---|---|
| Two LiveKit tests run only with the experimental `experimental-livekit-broker` feature, which CI does not switch on: `delayed_media_credentials_recheck_revocation_and_moderation` (a freshly minted token gives a timed-out member no right to speak) and `livekit_token_name_is_the_callers_username_not_the_body`. They ran by hand. The refresh test named below runs in normal builds. | Not changed. | `core/crates/wabi-server/Cargo.toml`; `.github/workflows/ci.yml` |
| Many "nothing was sent" checks use a quick round trip and then look at what arrived. The server runs each event in its own task, so a late leak could go unnoticed. These checks cannot fail by luck, but can pass by luck. Some tests also wait a fixed 50, 150 or 1000 milliseconds. | Noted in the repeat-run checks; only some sleeps were removed. | `fix-results.json`; `round6-tests.json` |
| `racing_answer_and_cancel_never_leave_a_signalling_link` was fixed once (`5b92f54`), then timed out once more in a full run under load. A connect-time bug suggested as the cause was confirmed by a second AI reader and fixed on 10 December (`da03c70`). Whether it caused the timeout is not proven. The test passed in the full run after the fix. | Watch it in later runs. | `round6-tests.json`; [After the report: the round of 10 December](#after-the-report-the-round-of-10-december) |
| The orphan-connection test of `b1ad0ef` waits about 5 seconds in real time, and no test covers the guest online count on its own. The job-file test of `231310b` was not run under strict file permissions. | Left by the fixers. | [After the report: the round of 10 December](#after-the-report-the-round-of-10-december) |
| `livekit_refresh_keeps_a_timed_out_participant_unable_to_publish` failed once in 17 runs, probably because tests share one global list of media nodes. | Unrelated to the fixes. | `fix-results.json` |
| The feedback-deletion part of `gallery_staff_reach_only_works_and_feedback_by_lower_rank` was never shown failing before its fix. | The edited test was not re-run on the old code. | `fix-results.json` |
| Two refusals rely on existing tests that nobody ran with the check removed: an admin banning another admin, and a non-owner clearing a channel. | Argued from reading the code. | `round6-tests.json` |
| A guest session carrying a staff account id is tested only on the report list, not the other staff-only pages behind the same check. | Pinned through one route only. | `round6-tests.json` |
| With the switch on, Lore and Tailcat actions are not in the test that strict actions still refuse a peer admin. The startup log line is not tested. One fix record notes that no test was found of a peer-admin reset aimed at an admin listed in the server configuration. | Optional, or the test setup cannot drive it. | `fix-results.json` |
| The 12 sandbox-only failures have never been confirmed passing anywhere. The whole-workspace suite, the features-full checks and the power-loss checks were not run. | The sandbox cannot run them. | `round6-tests.json`; `.agents/skills/wabi-run-tests/SKILL.md` |
| The socket module source is compiled twice under two names, so one piece of shared state is stored untyped. | Engineering clean-up. | `core/crates/wabi-server/src/lib.rs` |

**Documents and records**

| What is open | Why it is open | Recorded in |
|---|---|---|
| The default-deny test labels the password-reset row "admin_auth after Json", which is out of date. (`docs/SECURITY-MODEL.md` was corrected in `c4e70b1`.) | Fixers were told not to edit other files. | `core/crates/wabi-server/tests/authz_default_deny_contract.rs` |
| The titles of commits `1c2e1fe` and `3c75f27` claim more than they did. History cannot be rewritten. | A rewrite was forbidden. | Git history; `46e42e8` states the narrower claim |
| One example in `notes.json` still shows a placeholder address (192.0.2.5) where a private address was meant. | The file is not regenerated. | `docs/audits/evidence/2026-12-authz/results/notes.json` |
| The Spanish and Thai text for the switch was written by AI agents. No native speaker has checked it. | Needs a human translator. | `4c39c03`, `ac4e8f4`, `5c7e514`, `ab807a4` (`frontend/src/lib/i18n/locales/es.json` and `th.json`) |

A few smaller notes were recorded as deliberate, not as gaps. A timed-out player can still resign a game they are seated in. A banned presenter can no longer end their own presentation. An expired payment block still stops an admin lifting it on themselves. Deleting an inactive DM through the general room route is now refused.

### Open decisions beyond the numbered questions

These choices are yours. None of the 46 numbered questions covers them, or a question covers only part. Nothing was built for them.

You do not need to answer these now. They are filed together as backlog item B-20. If you want any of them acted on, name its row in your reply.

#### Security-relevant

| Area | The open choice |
|---|---|
| Admin actions without a password re-check | Revoking a session, clearing a login lockout, revoking an upload, payment blocks, saving admin policies, resetting metrics, re-queuing a job and changing service access work with a signed-in session alone. So do live ban, channel delete and role changes. Someone who steals an admin's session can do them. Question 11 covers only making admins and bot keys; that part is built on the branch (build round 8b1). |
| Member list for guests | The starting member list goes to every signed-in socket, guests included. Question 1 asks only about guest access by default. |
| Emergency console | The operator secret can be guessed without limit from the server machine. Question 44 built a separate local-only door (build round 8c3); since build round 8c5 the door has no rate limit at all, on purpose, because every caller is 127.0.0.1 and a limit would let any local program turn you away, and the server warns, without refusing to start, when the secret is shorter than 24 characters, an example from the docs, or cannot be sent in a header (question T2, and a new question from build round 8c5). A long but guessable secret is not caught. A service-gateway entry pointing at a local port that proxies to the server is not detected. |
| Whiteboard "desktop only" | The server checks it only against a label the app sends about itself, which a web browser can fake, and reading the board over the web API ignores it. The label "Web viewing has been disabled by the board owner" promises more than the server enforces. |
| Bots in rooms with experimental encryption | Bots can no longer choose server-readable mode. They can still record album agreement and enable or rekey a conversation. Consent saved before the fix may list a bot. |
| Recovery codes | Codes left by older ownership transfers, or kept through an operator reset, keep working until the next transfer. Recovery is not refused for a banned or deactivated account. If someone steals your password re-check and transfers ownership, your codes are spent too (written down in `docs/SECURITY-MODEL.md`). A rare race answers 500 instead of "not allowed". |
| Direct file transfers | The answer and connection-detail messages of a direct file transfer are not tied to an earlier offer between the same two people. Question 25 covers only offers. |
| Helper route passes | `GET /api/lan/route` gives a short-lived pass for any resource without checking access. Nothing accepts the pass yet; it must check access before any helper machine trusts it. Since `c977ad1` only registered members get one; guests and bots are refused. |

#### Other choices: smaller behaviour, screens and wording

| Area | The open choice |
|---|---|
| Incidents | When an incident is edited, the saved event names nobody (actor 0) as the person who did it. The person assigned to an incident can change its status, severity and assignee, and resolve it. |
| Voice moves by moderators | A moved member gets no entry in the new room, so in a listen-only room they can speak until their app rejoins. Dropping audio from such connections would cut off people a moderator just moved. |
| Voice and server rules | Joining voice does not check whether a member accepted the server rules. (The breakout-room part of timeouts is question 19.) |
| Lore projects | Creating a project does not check its name; checking it would break names with spaces. Deleting a channel leaves its Lore binding behind. A non-admin trying to relink a name once held by a deleted channel learns that a deleted channel held it. Question 35 covers only relinking and importing. |
| Invisible presence | The full member list shows every member as "active". An Invisible account's own screens see its status message cleared. |
| Web voice and channel controls | Non-admins are still offered breakout drags and folder moves the server refuses. Refused voice mute or deafen shows no message. |
| Admin password reset screen | Keeping the new password after a failed reset. A "bad request" or "not found" answer still says "check the connection". |
| Switch wording | The help text and warning were changed in three commits after the switch was first built (`ac4e8f4`, `5c7e514`, `ab807a4`), and `ab807a4` added a separate version shown to other admins. One addition says a sign-in as a demoted admin can read experimental encrypted messages sent to that account afterwards. The connection error still says "enter your password and confirm again". |
| Staff voice controls | The apps offer no staff controls to server-mute or server-deafen someone else, or end another person's presentation. The server supports these. |
| Switch updates | An admin's app that is offline when you flip the switch catches up only on reload or account change. The server decides either way. |
| Old voice mutes with no recorded placer | Only you can lift them, even on an admin's own account. |
| Server Center defaults | A staff comment on a report about an equal or higher rank is kept but does not move the report to "reviewing". A role-list save that would clear role reactions on a higher rank's message is refused whole. |
| Media room placement | You also get an error for an unregistered or revoked relay node. A non-owner admin moving an already placed room gets 403, not 409. Only you can move a placed room. |
| Timeouts in projects | A timed-out member cannot read the list of assistant runs, but can read project cards. |

### Findings first left without a second reading

"Not verified" means a second reader had not checked the finding. It did not mean "wrong".

In `findings.json`, 18 findings have the status "unverified". All 18 came from the extra hunts in areas the earlier passes had missed. On 10 December a second AI reader checked all 18 (see [After the report: the round of 10 December](#after-the-report-the-round-of-10-december)). The file was not updated. The middle column is what happened before that reading; the last column is the reading's verdict.

| Finding | In plain words | What happened before | Second reading, 10 December |
|---|---|---|---|
| gap-archive-export-restore-content#1 | A receipt that vouches for a controlled backup move is checked only with a key stored inside the same backup. | Became owner question 42 | Not a problem: a known limit of an operator-run workflow |
| gap-archive-export-restore-content#2 | Restoring an older backup brings back old sign-ins and lifted bans, because the sign-in key stays the same. | Became owner question 42 | Real, low. You answered question 42 on 10 December; built on the branch in build round 8c3 (not merged or deployed) |
| gap-archive-export-restore-content#3 | The desktop restore skips a community identity check when one file is missing. | Set aside to the backlog: needs someone who can already write your backups folder | Not a problem |
| gap-archive-export-restore-content#4 | Experimental replication sends sign-in secrets and other secret values to replica peers in plain form. | Became owner question 43 | Real, informational. You answered question 43 on 10 December; the sign-in key is kept out since build round 8c3 (`2caa109`); other secrets are still sent |
| gap-consensus-recovery-transport#2 | One connection error on the experimental recovery link can stop that link for the rest of the run. | Fixed on the branch (`3835e8d`, test `transient_accept_errors_are_not_fatal`) | Real, already fixed |
| gap-consensus-recovery-transport#3 | One enrolled backup peer could forge an availability receipt. | Set aside: the design document assumes peers that fail but do not cheat | Not a problem under that design; widening it is your choice |
| gap-guard-to-commit-atomicity#1 | Slow work held under the server-wide admission lock can stall every other request. | Set aside as a performance refactor, not an owner question; not fixed | Real, medium. Needs a large redesign of the Lore import; not fixed |
| gap-guard-to-commit-atomicity#4 | A bot's message send does not wait for a bot disable or key change happening at the same moment. | Set aside to the backlog | Real, low. Fixed on 10 December (`f40b859`, `620da24`, `57a0b94`) |
| gap-name-canonicalisation#3 | Outgoing message webhooks name the author only by display name, with no account id or bot flag. | Set aside as not an owner question; not fixed | Real, low. Your decision: it would send account ids to outside addresses |
| gap-name-canonicalisation#4 | Author names come from a sign-in token that can be 15 minutes old, and are saved. | Set aside to the backlog | Real, low. Not fixed: the change was judged too wide |
| gap-socketio-outside-rate-limit#1 | Live socket events have no rate limit, so costly events can be repeated very fast. | Set aside to the engineering backlog; rate limits were out of scope | Real, medium. Waits for a decision on limits |
| gap-socketio-outside-rate-limit#2 | Unauthenticated socket sessions are not limited in number or speed. | Set aside to the engineering backlog | Real, low. Waits for a decision on limits |
| gap-socketio-outside-rate-limit#3 | An IP block is not re-checked on an upgraded live connection. It has no effect today, because IP blocks load only at startup. | Set aside | Not a problem today |
| gap-socketio-outside-rate-limit#4 | Joining a whiteboard waited on the channel lock before the membership check. | Fixed on the branch (`eb013de`, test `non_member_whiteboard_join_does_not_wait_on_the_channel_gate`) | Real, already fixed |
| gap-tauri-ipc-boundary#1 | The desktop app's private-access tunnel relays any local program, including a tricked browser tab. | Became owner question 45 | Real, low. Question 45 still waits |
| gap-tauri-ipc-boundary#2 | Some native desktop commands skip the check that the request comes from the app's own main page. | Included in owner question 45 | Real, informational. Question 45 still waits |
| gap-tauri-ipc-boundary#3 | A server hosted by the desktop app trusted the developer web address in release builds. | Fixed on the branch (`15f5852`, `26aba18`) | Real, already fixed; a release build on a real device is still not checked |
| gap-tauri-ipc-boundary#4 | Per-server sign-in scopes are not a boundary inside the main desktop window; a strict content policy is the only control. | Included in owner question 45 | Real, informational. Question 45 still waits |

In `review.json`, 3 of the 145 problems reported against fix commits have no second-reader verdict. A repair was made for each anyway. On 10 December a second AI reader judged all 3 already fixed.

| Problem | In plain words | What happened after |
|---|---|---|
| helper#1 | An unreadable role record ranked as "member", so the "refuse when unsure" branch of the rank check could never trigger. | Repaired (`c424480`, test `staff_rank_fails_closed_when_the_stored_role_does_not_decode`); second reading: already fixed |
| peer-core#1 | The test that lists every rank-helper call could be fooled by a new helper that hides a call to the peer check. | Repaired (`943a3b7`, test `the_table_checks_catch_a_peer_call_hidden_from_classification`, fixed again in `6adacc0`); second reading: already fixed |
| peer-core#2 | No test showed that turning on the switch needs the owner's own password re-check, not another admin's. The code was already right. | A test case was added (`943a3b7`, in `owner_turning_on_needs_fresh_stepup`); second reading: already fixed |

### Notes sent to the backlog

`findings.json` has 33 entries with the status "backlog". These are real but small hardening notes. 32 are "hardening" and 1 is a "design question". 27 are low, 5 are informational and 1 is medium. They were sorted against the fixed code and not fixed at that time. Some have since been fixed on the branch. A timed-out member can no longer send whiteboard cursors (sio-whiteboard#1, `eb013de`). On 10 December: saving a layout no longer stores unchecked profile addresses (user#1, `9c7bdc0`, `af0eaec`); the media job file is readable only by the server's account (node-secrets#6, `1722def`, `231310b`); and a booster file lookup no longer tells an unknown upload from one in a channel you cannot open (boosters#1, `103f170`). Revoking a session by its id is owner-only since `0c7e219`, which closes the rank part of admin-2#3; it needed no password re-check until `9bc9138` (22 December, on the branch only). In build round 8b1: a bot no longer gets call relay passwords (the relay part of bot-reach#5, `8c51bb5`), and the helper list no longer goes to guests or bots (`c977ad1`; node-secrets#2 itself, an unpaired device on the local network showing up in that list, is unchanged for registered members). The statuses in the file were not updated.

| Group | Count | Two examples |
|---|---|---|
| Sign-in, sessions and admin safeguards | 6 | Password login has no per-account attempt limit, and the admin "clear login lockout" action does nothing (unauthenticated#8, the only medium one). Logging out revokes only the access token; the 30-day refresh token keeps working (auth#2). |
| Helper machines, home network and node secrets | 8 | The local-network discovery list includes any device that answers on the network as a media relay (node-secrets#2). A helper machine sends its pairing secret to its main server over plain HTTP to any address (node-secrets#3). |
| Timeouts and checks inside channel features | 7 | Writes to experimental encrypted-room settings skip the channel timeout (e2ee#2). Forum votes are not limited per account (forum-incidents#2). |
| Uploads and files | 5 | Profile-picture, branding and whiteboard uploads keep the file ending the uploader chose (uploads-files#4). Saving a layout stored profile media addresses without the checks the profile-media route makes (user#1, fixed on 10 December). |
| Calls, voice and media rooms | 4 | Joining a saved call ignores voice room rules such as listen-only and timeouts (calls#1). Creating a media room checks only read access, not the room type or size (media#1). |
| Bots, names and records | 3 | A bot with no channel grant can still change server-wide things such as custom emoji and Tailcat device keys (bot-reach#5; its call relay password part was closed in `8c51bb5`). Lifting a payment block records the blocked person, not the admin, as the one who did it (payments-2#1). |

### What this audit does not show

- **No human security review.** AI agents found, fixed and re-read everything. No human security reviewer has checked the findings, the fixes or the tests.
- **Not tried for real.** Everything was on a branch when this was written; the part up to `f07d419` is merged and live since 22 December, without the checks below being recorded as done. Tests ran against a local build in a sandbox, where 12 tests fail for known sandbox reasons. Nobody has tried a real call, a real browser, a real terminal or a real device.
- **The web app was not audited as an attack surface.** A check that exists only in the web app was treated as absent. Client changes were made only to match what the server enforces. The desktop app is a partial exception: one extra hunt looked at its native boundary. Its four findings had no second reading until 10 December. Then three were found real and wait for owner question 45, and one was found real and already fixed.
- **Runtime plugins.** The audit found no plugin loader in the server core. Plugins an operator installs are treated as trusted operator code, not checked.
- **Experimental replication and standby.** Their entry points were checked, and two extra hunts looked at the recovery link and at backup restore. Whether replicas really stay in step, or can safely take over, was not assessed. Replication is experimental and is not high availability (a guaranteed backup server that takes over).
- **The encryption itself.** The audit asked who may call what. It did not review the cryptography. New-room encryption stays experimental and is not independently verified or operator-blind. Plaintext fallbacks are server-readable.
- **Denial of service and rate limits** were out of scope, except where one gets around a permission check. A few findings touched them anyway. One weakness on the recovery link was made harder to exploit but not removed. Two socket rate-limit findings were set aside; a second reading on 10 December found both real, and they wait for a decision on limits. Password login has no per-account attempt limit (a backlog note).
- **Dependency advisories** (known holes in third-party libraries) were not checked.
- **Most of your answers are not built, and a few questions still wait.** You answered the 45 questions on 10 December (written into the plan), and your later replies the same day settled questions 4, 10, 19, 24, 38, 45 and 46 as well. Built on the branch so far: questions 28, 27 and 29; in build round 8b1 questions 38, 18, 20, 11, 8 and 4, the bot part of 22 and the server part of 6; in build round 8b2 question 39, the message part of 14, 30, 35 and the first part of 45, with 46 left as it is; in build round 8c1 question 1 and your fifth reply's answer 4; in build rounds 8c2 to 8c6 the answers named in the summary, the last of them on the call relay (ninth reply F3, repaired in build round 8c6, with the recommended side of N2, which you chose on 12 December). The rest is planned in `round8-build-order.json` and not built. The current list of questions is section 3 of [the handover](../plans/2026-12-12-authorization-build-handover.md). When this was written, three small follow-up questions in the plan, the four from build round 8b2 and one choice to confirm still waited for you, with the questions raised by build rounds 8c3, 8c4, 8c5 and 8c6 (you answered the three from build round 8c1 in your ninth reply and the two from build round 8c2 in your tenth).

