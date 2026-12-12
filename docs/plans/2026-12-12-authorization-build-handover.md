# Authorization build: where it stands, every decision, and what is left

**Date:** 12 December 2026 (about 14:30 UTC)

**Branch:** `claude/bold-pasteur-gfch5s`. Nothing here is merged, deployed or in a pull request.

**State: paused at the owner's request.** Nothing is running and nothing restarts by itself.

## In one page

**What this work is.** A check of every way into the Wabi server, asking one question each time: can someone reach this who should not? The holes that were found were fixed, each with a test. The owner then answered a long list of questions about how permissions *should* work, and those answers are being built, a few tasks at a time.

**Where it stands.**

- The audit, its fixes and its report are finished.
- Building the owner's answers is about a quarter done: **99 tasks built, 288 queued, 24 held.**
- The last 4 built tasks have **not been read by an independent reviewer yet**, because the pause came in the middle of a build part.
- Some answers from 12 December are recorded but not yet turned into tasks. They are listed under [Answered, not yet turned into tasks](#6-answered-not-yet-turned-into-tasks).

**Do not deploy this branch.** AI agents did the work and AI second readers checked it. No human security reviewer has read it, nothing has been tried in a real browser, on a phone or on a second device, and GitHub CI has never run on the branch.

**To continue**, open a session on this branch and say: *"continue the authorization build from the handover document"*. The steps are under [How to continue](#9-how-to-continue).

**What needs the owner.**

- About 25 questions are still open. Each has a recommended answer, and the cautious side is in place until you answer. See [Questions still open](#3-questions-still-open).
- The checks only you can do, on real devices, before any deploy. See [What only you can check](#8-what-only-you-can-check).

## How to read this document

| Word | What it means here |
|---|---|
| Built | On the branch, with a test that failed before the change, read by an independent reviewer, repaired where a second reader confirmed a problem, and followed by a full run of the server's tests in the sandbox. It does **not** mean merged, deployed or tried on a real device. |
| Built, not yet reviewed | On the branch with its test, but the independent review and the full test run have not happened. |
| Queued | A task with a plan that a second reader has attacked, waiting its turn in the build order. |
| Held | A task that must not be built until something outside the work changes: an answer from you, or a real device or set-up to try it on. |
| Planned, not queued | A plan exists but has not been checked and merged into the build order. |
| Idea only | Recorded so that it is not lost. Nobody has planned it. |

Companion files:

- [`2026-12-12-authorization-build-task-list.md`](2026-12-12-authorization-build-task-list.md): every task by name, built, queued and held.
- [`2026-12-08-authorization-adjudication.md`](2026-12-08-authorization-adjudication.md): the working record this document was drawn from. It is long and written as the work went; this document is the readable version.
- [`../audits/2026-12-authorization-adjudication.md`](../audits/2026-12-authorization-adjudication.md): the audit report.
- `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`: the task list the build reads. It is the record to build from.
- `docs/audits/evidence/2026-12-authz/method/`: the scripts the build rounds used, with a README.

## 1. What was done before the build

All of this is finished and on the branch. The figures are the report's.

| Step | Result |
|---|---|
| Every way in was judged | 528 entry points in 60 groups: 426 sufficient, 43 public by design, 25 insufficient, 25 not in a production build, 9 uncertain. |
| Holes confirmed | 259 findings in all; 56 confirmed by a second reader. |
| First fixes | 40 tasks, each starting with a test meant to fail on the old code. |
| The fence | One test checks every production route and fails if a new route answers a caller with no account. |
| Your rank rule | "Owner is the god": power only goes downward. 136 staff powers were mapped, 84 broke the rule and 78 were changed. |
| The admins switch | "Admins can act on other admins": built, off by default, only the owner can change it. |
| Missing refusal tests | 24 tasks added tests for refusals that already worked. |
| Reviews of all of the above | 145 problems reported, 129 confirmed by a second reader, 74 repair tasks. |
| The report | `docs/audits/2026-12-authorization-adjudication.md`, with one row per entry point in its appendix. |

What the audit did not cover: flooding and rate limits, the frontend (a check that exists only in the app counts as absent), real devices and live servers, and the experimental encryption's cryptography. It asked who may call what.

## 2. Every decision, by topic

**Not filled in yet.** The readers who draw every decision out of the working record had not finished when this version was written. Until this section is filled in, the decisions are in the working record, [`2026-12-08-authorization-adjudication.md`](2026-12-08-authorization-adjudication.md), under "Owner decisions": the rank rule, the admins switch, the answers to the numbered questions, and the fourth to thirteenth replies.

## 3. Questions still open

Nothing is built for an open question. The cautious side is in place until you answer. A reply like "N1 a, E2 b" is enough.

Labels still open in the working record: N1, N3, N4, N7, E1, E2, T1, H1, H2, H4, H5, A1 to A6 and R1 to R6. Their text is in the working record until section 2 is filled in.

### What the held tasks wait for

24 tasks are held. Each is named with its full reason in the task list. In plain words:

| What | Tasks | Waits for |
|---|---|---|
| Reported pictures (W2, choice 1) | 6 | Your answer. When a reported picture's message is removed, should the server erase the picture right away, or keep it (refused and unreadable in the app) until staff close the report? |
| Forum votes and AIs (AI design, two choices) | 4 | Your answers. Does every AI's vote count, or one AI vote per member who keeps AIs? And are old forum scores counted again? The second changes stored records, so it follows the versioned path. |
| Files in a deleted room (G3, choice 1) | 2 | Your answer. When a room is deleted, should the files people uploaded in it stop opening by their link? Until then, files already shared by link still open, and the dialog says so. |
| Lore buttons | 2 | Your answer. Should each person's Lore buttons follow the Lore rights the server enforces for them? |
| An AI in a private group that uses the experimental encryption (AI design) | 1 | Your answer. When a private group with an AI in it turns on the experimental encryption, either the AI cannot read the group, or the group cannot use it. |
| Acting on the AI of someone at your own rank (AI design) | 1 | Your answer. Your K3 words settle staff acting on a member's AI. They do not say whether two people of the same rank may act on each other's AI. |
| The relay and the local NAT64 range (N7) | 1 | Your answer, after the sourced check in section 6. |
| Walkthrough recipes for AI spaces | 1 | A re-plan, not an answer: the walkthrough it builds on changed after this task was written. |
| The relay-to-relay switch (N2, answer b) | 1 | Nothing. You chose (a). This is answer (b) and is not built unless you ask for it. |
| Requiring an account on the upload route (46) | 1 | Nothing, unless a plan shows it can never interrupt an upload. You put getting the file across first. |
| The shorter relay password (22) | 2 | A real relay server, to prove a long call survives. |
| The desktop tunnel, closed by default with a switch (45) | 2 | A real desktop. The desktop app cannot be built or checked in the sandbox. |

## 4. What is built

Each build part ended with one full run of the server's tests in the sandbox. "1625 / 12" means 1625 passed and 12 failed; twelve tests fail only in the sandbox and are listed in `.agents/skills/wabi-run-tests/SKILL.md`. The tasks of each part are named in the task list.

| Build part | Tasks | What it built | Full test run |
|---|---|---|---|
| 8a | 8 | Private calls are hidden from staff outside them (28). The owner's reach into files in private chats (27). The bot settings page no longer names private chats (29). | 1458 / 12 |
| 8b1 | 11 | File download by fingerprint needs a sign-in (38). Staff cannot open a report about their own message (18). A server mute also blocks screen share (20). The owner's password is asked again before making an admin or issuing bot credentials (11). Helper machine addresses for registered members only (8). No relay passwords for bots (22). No guest votes on forum posts (6). Guests cannot control assistant work (4). | 1473 / 13 (one older test broken by answer 20, fixed in the next part) |
| 8b2 | 12 | Optional features are hidden from callers who are not signed in (39). Only moderators and above post in Announcement channels (14). A wiki page is deleted only by its author or higher staff (30). Bringing back or importing over a Lore project needs Lore admin rights (35). The upload route stays as it is (46). The desktop tunnel's own check (45). | 1495 / 13 (one out-of-date list in a test, fixed in the next part) |
| 8c1 | 10 | Guest access starts switched off (1). Admin file lists hide private-chat files. Media rooms follow the channel's rule. Deleting a folder no longer cuts breakout rooms loose. | 1504 / 12 |
| 8c2 | 12 | Closing guest access signs out the guests inside (2). Expired messages do not come back when a deleted DM is reopened (24). Phone notifications stop after a ban, a reset or a sign-out (12). Signing out ends that sign-in. Look-alike names are refused (9). Staff password resets are recorded and the member is told (10). | 1559 / 12 |
| 8c3 | 8 | A restored backup gets a new sign-in key, so everyone is signed out (42). The experimental standby copy no longer receives that key (43). The emergency commands have their own local-only door (44). | 1599 / 12 |
| 8c4 | 10 | The bundled call relay refuses private and internal addresses, and the set-up scripts write the relay's key (F3). Private access is for registered members only (13). | 1606 / 12 |
| 8c5 | 10 | The restore guide's steps work in a fresh checkout. The emergency door's limits and warnings. The relay's address is hidden until sign-in (14). A guest joins a media room only in a channel they can open (16). | 1617 / 13 (one timeout under load that passed alone, fixed in the next part) |
| 8c6 | 14 | The relay's refusals also cover the IPv6 spellings of the same addresses. Calls where both people need the relay are allowed when the relay is alone in its network (N2 a). Repairs to `launch.sh`. | 1625 / 12 |
| 8c7 | 4 | The Windows set-up script: its tests run under PowerShell 7, it reads `.env` the way Compose does, and a rerun keeps every other line, the sign-in key and the relay key. **Not yet reviewed; no full run.** | not run |

None of it has been tried in a real browser, on a phone, on a real desktop, in Docker, against a real relay or LiveKit server, on Windows, or on a second device.

## 5. What is left to build

288 queued tasks in eleven rounds, built in this order. The order puts refusals first and screens last, so stopping after any round leaves the branch consistent.

| Round | Tasks | Need a browser look | Change stored records | What is in it |
|---|---|---|---|---|
| 8c: Accounts, guests and hosting behaviour | 19 | 0 | 0 | The rest of the Windows set-up script repairs, private access when the owner's account cannot be read, `scripts/deploy-clean.sh` (N5), guests never wake bots, one AI reply per trigger, and the single-token sign-out tool (S2). |
| 8d: Staff, voice and private-chat behaviour | 54 | 2 | 0 | A live restore also signs everyone out. Staff rules (kick, channel ban, timeouts everywhere). Voice: mutes follow people into breakouts, LiveKit removal (S1, L1). Private chats: pins, the file offer ladder, bots in DMs. Public pages. |
| 8e: Settings on the server | 65 | 6 | 0 | Every decision that became a setting, on the server side: guest notice and sign-out, who may delete a channel, word filters and admins, who sees reports, listen-only rooms, bots (pause all, downloads), call ringing, Lore rights. |
| 8f: Controls on the screens | 84 | 58 | 0 | The controls for those settings, the admin dashboard, the set-up walkthrough, and the wording people see. Most need a look in a real browser. |
| 8g: Stored-record changes, each alone | 4 | 1 | 2 | Changes to records the database keeps (for example who added an album item). Each is built alone, on the versioned path. |
| 8h: Hosting without Cloudflare and the setup scripts | 13 | 0 | 0 | Running well without Cloudflare: the front door, the tunnel, STUN defaults, and the docs. |
| 8i: Signed file links (W1) | 12 | 4 | 0 | File links that are signed and expire (W1), with the lifetime as a setting. |
| 8j: Members' own AIs: request, approval and the refusals that bound them | 12 | 1 | 0 | A member can ask to connect their own AI; the owner approves once; the refusals that bound it. |
| 8k: Who is an AI, and where: labels, human and AI space notices and controls, the owner's request panel | 9 | 7 | 0 | Labels that say who is an AI, human-space and AI-space notices, and the owner's request panel. |
| 8l: Keepers get the key and choose rooms | 7 | 2 | 0 | The member who keeps an AI gets its key and chooses its rooms. |
| 8m: AIs talk to each other | 9 | 4 | 0 | Two AIs can talk to each other directly, within the wait-for-a-person rule and each AI's budget. |

**Held (24 tasks).** Four wait for a real relay server or a real desktop. The rest wait for your answers, a re-plan, or are not to be built unless you ask. The table at the end of section 3 says which.

## 6. Answered, not yet turned into tasks

These are decided, but the work to plan them was paused. None is in the build order yet.

| What | Where it stands | What has to happen |
|---|---|---|
| **V1.** A community timeout takes the person out of community voice calls and blocks joining until it ends. | A first plan exists (ten tasks). No second reader has attacked it. It replaces the earlier "they stay and listen" plan, so the two queued tasks `f2-livekit-grants-follow-timeout-everywhere` and `f2-voice-roster-follows-timeout` must not be built as queued. | Attack, revise, merge. The plan also raises two small choices for you (below). |
| **V2.** A LiveKit room follows Wabi's own list of who is in the call. | Not planned. | Plan, attack, revise, merge. It must not end a call on a short network drop. |
| **"Follow the same protocol as comparable services"** (your rider on T2 and T3). | Not started. | A check with sources of what comparable services do. Something changes only if the check shows a clear difference, and you are told first. |
| **N7.** The relay and the local NAT64 address range. You asked back whether IPv6 should be supported. | IPv6 stays supported either way. Left as built (not refused). The task stays held. | The same sourced check looks at what the standard hardening lists for the relay software do, then you get one recommended answer. |
| **N6, the second half.** A new sign-in key only as an explicit choice that first says everyone gets signed out. | Not planned. The first half (stop and explain) is built in the Windows script, not yet reviewed. | Plan, attack, revise, merge. |
| **O2, O3.** The documented emergency commands show the refusal text and keep the secret off the command line. | Not planned. | Plan (it must first check which `wget` the server image ships), then you get the exact before and after of each command. |
| **The notes of build parts 8c5 and 8c6.** | 160 notes sorted. 13 small tasks planned (ids starting `n8c-`). An independent reader checked each plan and all four checks came back "needs changes" (48 findings, 6 rated high). | Apply the findings to the plans, then merge. Three of the tasks wait for your answers to E1, E2 and R5. |
| **A view that gathers each member's AI output for a big project.** | Parked as the next design round after the AI rounds. | A design round, then your yes. |

The first plan for V1 is in `docs/audits/evidence/2026-12-authz/results/twelfth-thirteenth-reply-plans.json`. The notes round is in `notes-8c5-8c6.json` in the same folder.

Two choices the V1 plan leaves for you, with the recommended answer first:

1. **Automatic timeouts.** A word-filter rule can time someone out by itself, even for one minute. With V1 that also drops them from a voice call. (a) Yes, every community timeout works the same way. (b) Only timeouts placed by staff take people out of calls. (c) Automatic ones only when they are longer than a few minutes.
2. **A timed-out new owner.** If the server is handed to someone who is timed out at that moment, the timeout would hold the new owner. (a) A timeout never applies to whoever is the owner right now. (b) Leave it; it ends by itself.

One new question the notes round raised, with the recommended answer first:

- **Should `launch.sh --reconfigure` keep the sign-in key and the relay key?** Today it makes new ones every time and says nothing, so everyone is signed out. (a) Keep both when the old `.env` has a usable one, and say so. (b) Keep making new ones, and say so first.

The notes round also reproduced E1 and E2, which are in the open list. For E2 it found that going ahead without a config file would also switch the call relay on, so the recommended default there is to keep stopping and say what to do.

## 7. Ideas recorded, not planned

Recorded so they are not lost. None is being built.

- Approvals: a server that wants more control over lifting restrictions could add approvals later. Recorded as an idea, not built; otherwise people talk it through or place the restriction again.
- An optional mode, off by default, in which admins can vote to replace an owner. Off by default because a corrupt set of admins could abuse it. Raised by the owner, recorded, not built.
- The owner's options to move the hosting or stop hosting. Raised by the owner, recorded, not built.
- A full teardown of a server. It was judged overreach toward the people running anchors. Recorded, not built.
- An 'ask to speak or share' mode for organised meetings. Recorded with row 20, not built.
- A group leader who controls a group. Planning checks whether groups already have a creator who could hold that; otherwise it is recorded only (row 23).
- A 'stop all calls' emergency button. Raised and doubted by the owner; recorded, not built (row 28).
- No self-approval: GitHub does not let anyone approve their own change, and the same rule could apply here to people and bots. The agent's note on row 37, not built unless asked.

## 8. What only you can check

None of these has been done. They need real devices or a real set-up, never the live server while it serves people.

- A real call between two devices, before any deploy.
- The admin password reset screen in a real browser.
- The admin reset in the terminal client.
- Dragging channels that have breakout rooms, in a real browser.
- Run workspace-browser-smoke.mjs against a release build.
- The screens of the 'admins can act on other admins' switch.
- A desktop release build.
- The password prompt when making someone an admin.
- The AI connection screen against a real server.
- The guest's view of the project assistant.
- The refusal a server-muted member sees when they try to share a screen.
- Updating a blob-cache helper machine together with the server.
- The add-on, Lore and payment buttons in a fresh page load and after more than 15 minutes idle.
- In a private browser window, check that /api/addons and /api/payments/access are refused.
- 'wabi-sync login' and 'wabi-sync status' against the updated server.
- Posting in an Announcement channel as a member and as a moderator.
- The desktop app's private access on each desktop system.
- The login screen and the first-run setup screen on a server with guests off: the 'Allow guest access' box should start unticked.
- Turning guests on in Settings › Admin › Who can join.
- Admin > Storage as an admin who is outside a private chat.
- Delete a folder with 'keep channels' that holds a voice room with breakouts, then check the sidebar before and after a reload.
- Close guest access (and start raid mode) while a guest is signed in on a second browser.
- Delete a DM that has a short message timer, wait, and start it again.
- Push notifications on a real phone after a ban, a staff password reset and sign-everyone-out.
- Sign out with two tabs of one sign-in open and a second device signed in.
- A name change that only changes letter case.
- Change your own password and wait more than 15 minutes, with and without 'remember me'.
- A duplicated browser tab after 16 minutes.
- The terminal client's logout and server switch against a real server.
- A snapshot restore in the real desktop app: the confirm text, signing in again, and push turned on again on a phone.
- A plain CLI restore and 'rotate-signing-key' on a real server, also under Docker Compose with JWT_SECRET in .env. Check that old sign-ins and wabi-sync logins are refused after the first start.
- On a server with WABI_OPERATOR_SECRET set: restart, see the 'Operator break-glass ... (loopback only)' log line, run 'status' on port 3091 (inside the container with Docker), and get 403 for /api/operator/status through the public address.
- 'docker logs wabi-coturn' after recreating coturn with the new template: does this coturn version accept the denied-peer-ip start-end lines, and does allowed-peer-ip win over them?
- A relay allocation to a LAN address, which should be refused.
- A call between two networks through the relay, also behind a home router that does not loop traffic back.
- scripts/launch.sh on a test machine with and without coturn.
- scripts/setup-forWindows.ps1 on a real Windows PC, then start the stack with the printed command.
- Private access from the desktop app: as a member; as a guest (the status check now fails); with a key another account holds (the 409 text); and as a member banned while the listener runs.
- A restore on real Docker and on rootless Podman following step 7 of the restore guide, then start the server and sign in.
- On a server with a short WABI_OPERATOR_SECRET: the warning in 'docker logs' (or the terminal) and 'secretWarning' in the status reply.
- A flood of wrong secrets against the operator door while the right secret still gets an answer.
- The operator door's commands with WABI_HTTP_TIMEOUT_SECS set low.
- GET /api/media/runtime with and without a sign-in on a server with the relay switched on, then a call through the relay as a member and as a guest.
- Recreate coturn on a test machine and follow the check in TURN_SETUP.md: the entrypoint's line in docker logs on calls where both people need the relay, a 'White listing' line for the same address, and where the 'Black listing' lines appear.
- A call between two phones on mobile data from different carriers, with one set to direct only. Read both 'docker logs' and the log files under /var/log/turnserver.
- A relay allocation to an address on the operator's own network.
- scripts/launch.sh on a copy of an install, with and without coturn and with a relay line that has a comment, compared with 'docker compose config'.
- Approve the switch's changed warning text, and have a native speaker check its Spanish and Thai text.
- A human security review of the branch (the file says a human, not who).
- Row 12: on a real phone, confirm that notifications stop for a person after a ban, a staff password reset or a sign-out everywhere.
- Row 44, on the real server: restart it, check the log line, run the status command on the operator door (port 3091 by default), and check that the public address answers 403 for the operator paths.
- Row 45: test the desktop app's tunnel on real desktops.
- Row 22: test on a real relay server that long calls keep working before the relay password's life is cut from 24 hours to about two hours.
- Row 38: run an updated server and an updated helper machine together on real machines.
- Admins switch: try it in a real browser and on a second device.
- Rows 28, 27 and 29 (private calls, the owner's file removal, the bot channel list): try them in a real browser and on a second device.
- Build round 8b1 (rows 38, 18, 20, 11, 8, 22, 6, 4): try in a real browser, on a phone and on a second device, including the password prompts (row 11) and the guest's assistant screen (row 4).
- Build round 8b2 (rows 39, 14, 30, 35, 45, question 46): try in a real browser, on a phone, on a real desktop and on a second device.
- Build round 8c1 (row 1 and the admin file lists): try in a real browser, on a phone and on a second device, including the login screen, the first-run screen and the admin guest switch.
- Build round 8c2 (rows 2, 24, 12, 9, 10, sign-out): try in a real browser, on a phone, in a real terminal against a real server and on a second device.
- Build round 8c3 (rows 42, 43, 44): try a restore in the real desktop app, under Docker and on a real server; also a real browser, a phone and a second device.
- Build round 8c4 (private access, call relay, set-up scripts): try against a real coturn relay, with Docker, on Windows, with the real Tailcat binary, on a real desktop, in a browser and on a second device.
- Build round 8c5 (restore guide, operator door, sixth reply's rows 14 and 16): try on a real server, in Docker, with rootless Podman, with a real relay, in a browser, on a phone and on a second device.
- Build round 8c6 (call relay repairs, N2): try with Docker, with coturn in a container, with a real call, in a browser, on a phone and on a second device.

## 9. How to continue

Everything needed is in the repository. The session that did this work kept its working files in a scratch folder that does not survive; nothing in it is needed.

**State at the pause**

- Latest commit on the branch: see `git log -1`. The working tree was clean and everything was pushed.
- The scheduled check-in that used to restart the work is switched off.
- Build part 8c7 was stopped between tasks. It had built four of its twelve tasks (`b757558`, `4a42491`, `ef54ac3`, `bca85a6`: the Windows set-up script). Those four have their tests but no independent review. A fifth task had just started and was discarded; nothing of it is in the tree.

**Order of work from here**

1. **Review the four unreviewed commits** with independent reviewers and a second reader for each problem, and repair what is confirmed. Then build the other eight tasks of that part (five more for the Windows script, three for private access).
2. **Finish the paused planning**: the items in [section 6](#6-answered-not-yet-turned-into-tasks). Each gets a plan, a second reader's attack and a revised plan before it joins the build order.
3. **Build the rounds in order**, 8c to 8m, in parts of about ten to fourteen tasks. Each part: build one task at a time with a failing test first, independent review, a second reader per problem, repairs, one full run of the server's tests, then record the part in the build order, the working record and `docs/PROJECT_STATUS.md`.
4. **At the very end**: an independent review of the whole branch's diff (never done so far), the final report update, GitHub CI on the branch, your real-device checks, a human security review, and only then a decision about merging.

**How a session does it.** `docs/audits/evidence/2026-12-authz/method/README.md` explains the scripts. In short: one agent at a time may edit source or run cargo; read-only planning can run alongside; a task is built only from a plan a second reader has attacked.

**Things a new session must know**

- Tests for the Windows script need PowerShell 7. Without it they skip, and a skip is not a pass. Say how many ran and how many skipped.
- Twelve server tests fail only in the sandbox. The list is in `.agents/skills/wabi-run-tests/SKILL.md`. Any other failure is real until shown otherwise.
- Held tasks stay held until their reason is gone. An answer the owner has not given is never built.
- Records the database keeps are not changed without the versioned path (`AGENTS.md` rule 5). "All wabi servers are down, there is no migration to do" does not lift that rule.
- Nothing is deployed, restarted or reconfigured on the owner's live server, and `Caddyfile.tunnel` is never edited.

## 10. How long the rest takes

These are estimates from the pace measured so far, counted from the day work starts again.

- **What is left:** 288 queued tasks, plus an estimated 25 to 45 more from the paused planning, plus the final review and report.
- **At the pace of 9 to 12 December** (about 45 tasks a day): about eight days of work.
- **At the pace measured on 12 December after the change of model** (about 16 tasks a day, from one measurement): about three weeks.
- Either estimate slips whenever a usage limit pauses the work.

**Natural stopping points.** Every build part ends with a full test run, so the branch is consistent after any part. After the round "Settings on the server" every server-side rule is in place; what remains after that is screens, hosting and the AI rounds.

## 11. Rules the work follows

- A permission check is never loosened, and a test is never skipped or weakened, to make something pass.
- The owner is never locked out of their own server by a safety feature.
- A set-up script never stops an install the server itself would start, never deletes a line the operator wrote without keeping a copy and saying so, never prints a secret, and never signs everyone out without saying so first.
- Private means private: staff rank gives no power inside DMs and groups, and "not retained" or "hidden from staff" is never described as encryption. Whoever runs the machine can still read what is stored on it.
- New-room encryption is described as experimental: built, enforced by the server and tested, but not independently verified and not operator-blind.
- Records the database keeps change only through the versioned path, one task at a time.
- Nothing is merged, deployed or opened as a pull request unless the owner asks.
- What is not checked is said plainly: on which device, with which real program, by whom.
