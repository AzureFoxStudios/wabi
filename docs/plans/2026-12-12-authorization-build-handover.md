# Authorization build: where it stands, every decision, and what is left

**Date:** 12 December 2026, corrected on 22 December 2026. The work was paused on 12 December at about 14:25 UTC; what was built since then is named below.

**Branch:** `claude/bold-pasteur-gfch5s`.

**Merged and live:** the branch up to `f07d419` was merged into `main` in pull request 436 (`cbada74`) on 22 December 2026 and was put on the owner's live server the same day. Everything built on the branch after that was merged into `main` in pull requests 437 and 438 (`638e0ee9`) on 24 December 2026. Most of it was already running there since 16 December. It holds build parts 8a to 8c8, the three first tasks of 8d as they were first built, the repair of the bot list lock, and the invite that connects an AI to a Project.

**Live since 22 December, in `main` since 24 December:** the owner's server was updated twice more on 22 December, to `228308e` and then to `f66c6aa`. That brought human spaces, the repairs of what the browser walkthrough found (one of them keeps pins, quotes and attachments on a message after a restart), the server's half of the LiveKit removal, the pause of all bots, what guests see and do, the slow-down of password guessing, the screen where the owner ticks the rooms of a bot, one AI invite for the whole server, and private messages from an AI to the person who connected it.

**In `main` since 24 December, live since 26 December:** the set-up without Cloudflare, who may speak in a voice room, AIs that answer each other, private access after a ban and call helpers, announcement channels with who deletes channels and look-alike names, the choices about private chats, mutes and timeouts, the sign-out after a restore, the Rules overview, the limits for AI use, and who hears that a room changed.

**State on 12 December: paused at the owner's request.** Build parts 8c8 and 8d, parts 1 to 3, followed on 13 December, and the work named above on 22 and 23 December. Three parts are being built in branches of their own: file links that need a sign-in, the first-time set-up walkthrough, and signing out with notifications.

## In one page

**What this work is.** A check of every way into the Wabi server, asking one question each time: can someone reach this who should not? The holes that were found were fixed, each with a test. The owner then answered a long list of questions about how permissions *should* work, and those answers are being built, a few tasks at a time.

**Where it stands.**

- The audit, its fixes and its report are finished.
- Of the tasks written so far for the owner's answers, all but three are built: **407 tasks built, 0 queued, 3 held.** One of the three waits for your answer; two are not to be built unless you ask.
- Build parts 8c7, 8c8 and 8d, parts 1 to 3 (twelve tasks), were built without an independent review: the pause came in the middle of 8c7, and the session that went on had no second reader. AI reviewers read them afterwards, 8c8 and 8d in the review of pull request 435 (13 December) and 8c7 on 22 December, and what they confirmed was repaired. See [What is built](#4-what-is-built).
- Some answers from 12 December are recorded but not yet turned into tasks. They are listed under [Answered, not yet turned into tasks](#6-answered-not-yet-turned-into-tasks).
- Every decision made so far is listed by topic in [`2026-12-12-authorization-build-decisions.md`](2026-12-12-authorization-build-decisions.md); [section 2](#2-every-decision-by-topic) has the summary.

**Before the newer part of this branch is deployed, it needs checks on real devices.** AI agents did all of this work and AI reviewers checked it. No human security reviewer has read any of it, neither the part that is live nor the newer part. The checks on real devices in [section 8](#8-what-only-you-can-check) have not been done for either part.

**GitHub's checks** ran twice. On 13 December, on pull request 435's head `4573741`: 31 checks, 25 passed (the whole Rust test suite among them), 3 were skipped and 3 failed, none because of that pull request (see [its review](../audits/2026-12-13-pr-435-review.md)); one of the three, the office browser test, failed because of this branch and was repaired in `d06ae5b`. On 22 December, on pull request 436's head `adff8ad`: 36 checks, 31 passed (the Rust tests, and the Windows, macOS, Linux and Android builds among them), 3 were skipped, one macOS check had not started when the pull request was merged, and one failed: GitHub's code scan, whose findings were not read for this document. On 24 December, on `main` at `638e0ee9`, which holds the newer part of the branch: all passed.

**To continue**, open a session on this branch and say: *"continue the authorization build from the handover document"*. The steps are under [How to continue](#9-how-to-continue).

**What needs the owner.**

- 69 questions are still open. Most have a recommended answer, and the cautious side is in place until you answer. See [Questions still open](#3-questions-still-open).
- The checks only you can do, on real devices, before any deploy. See [What only you can check](#8-what-only-you-can-check).

## How to read this document

| Word | What it means here |
|---|---|
| Built | On the branch, with a test that failed before the change, read by an independent reviewer, repaired where a second reader confirmed a problem, and followed by a full run of the server's tests in the sandbox. It does **not** mean merged, deployed or tried on a real device. The reviewers were AI agents. For the work of 22 December no full run on the finished branch is recorded yet. |
| Built, not yet reviewed | On the branch with its test, but the independent review and the full test run have not happened. |
| Queued | A task with a plan that a second reader has attacked, waiting its turn in the build order. |
| Held | A task that must not be built until something outside the work changes: an answer from you, or a real device or set-up to try it on. |
| Planned, not queued | A plan exists but has not been checked and merged into the build order. |
| Idea only | Recorded so that it is not lost. Nobody has planned it. |

Companion files:

- [`2026-12-12-authorization-build-decisions.md`](2026-12-12-authorization-build-decisions.md): every decision by topic, with your words, who decided and where it stands.
- [`2026-12-12-authorization-build-task-list.md`](2026-12-12-authorization-build-task-list.md): every task by name, built, queued and held.
- [`2026-12-08-authorization-adjudication.md`](2026-12-08-authorization-adjudication.md): the working record this document was drawn from. It is long and written as the work went; this document is the readable version.
- [`../audits/2026-12-authorization-adjudication.md`](../audits/2026-12-authorization-adjudication.md): the audit report.
- `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`: the task list the build reads. It is the record to build from.
- `docs/audits/evidence/2026-12-authz/method/`: the scripts the build rounds used, with a README.

## 1. What was done before the build

All of this is finished, and in `main` since 22 December. The figures are the report's.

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

There are 289 decisions, far too many for one page, so they are in their own file: [`2026-12-12-authorization-build-decisions.md`](2026-12-12-authorization-build-decisions.md). Each entry there gives the question, your words where the record has them, what was decided and by whom (you, left to the agent, or the agent's own choice that you can correct), and where it stands.

Six readers drew these out of the working record. A second reader corrected the first of the six parts. The second read of the other five parts was cut off by a usage limit, so they were read once. Where this list and the working record differ, the working record is right.

| Topic | Decisions | Built | Partly built | Queued | Held | Planned, not queued | Nothing to build | Other |
|---|---|---|---|---|---|---|---|---|
| Rank and staff powers | 16 | 13 | 1 | 0 | 0 | 0 | 2 | 0 |
| The "admins can act on other admins" switch | 17 | 16 | 1 | 0 | 0 | 0 | 0 | 0 |
| Guests | 20 | 18 | 0 | 0 | 0 | 0 | 1 | 1 |
| Accounts and sign-in | 21 | 20 | 0 | 0 | 0 | 0 | 1 | 0 |
| Moderation, safety and reports | 13 | 12 | 0 | 0 | 0 | 0 | 0 | 1 |
| Voice and calls | 13 | 12 | 0 | 0 | 0 | 0 | 0 | 1 |
| LiveKit (experimental) | 3 | 2 | 0 | 0 | 0 | 1 | 0 | 0 |
| The call relay | 14 | 9 | 1 | 0 | 0 | 0 | 3 | 1 |
| DMs and groups | 6 | 6 | 0 | 0 | 0 | 0 | 0 | 0 |
| The owner's reach into private chats | 12 | 12 | 0 | 0 | 0 | 0 | 0 | 0 |
| Content and files | 16 | 13 | 1 | 0 | 0 | 0 | 1 | 1 |
| Lore and projects | 8 | 4 | 1 | 0 | 0 | 0 | 3 | 0 |
| Bots and AIs | 40 | 34 | 1 | 0 | 0 | 1 | 2 | 2 |
| Public pages | 4 | 4 | 0 | 0 | 0 | 0 | 0 | 0 |
| Hosting, backups and restore | 11 | 9 | 0 | 0 | 0 | 0 | 2 | 0 |
| Set-up scripts | 8 | 6 | 1 | 0 | 0 | 0 | 0 | 1 |
| The emergency commands | 14 | 10 | 0 | 0 | 0 | 2 | 2 | 0 |
| Private access and the desktop tunnel | 8 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| Set-up walkthrough and admin dashboard | 10 | 10 | 0 | 0 | 0 | 0 | 0 | 0 |
| Hosting without Cloudflare | 8 | 6 | 0 | 0 | 0 | 0 | 2 | 0 |
| How the work is run | 21 | 5 | 0 | 0 | 2 | 1 | 13 | 0 |
| Other | 6 | 3 | 1 | 0 | 0 | 0 | 1 | 1 |
| **All** | **289** | **232** | **8** | **0** | **2** | **5** | **33** | **9** |

"Built" and "queued" here count decisions, not tasks: one decision can need several tasks, and "partly built" means some of its tasks are built and some wait. "Other" covers entries the record gives no later status for, mostly choices from the first days that were left unchanged and reported.

**The decisions that shape everything else**

- **The owner is the top of the ladder, and power only goes downward.** A lower rank never acts on a higher one, undoing counts as acting, and server rank gives no power inside DMs and groups. *Built.*
- **Equals act on each other only if the owner switches it on.** "Admins can act on other admins" is off by default. With it on, admins still never edit each other's content, and a restriction the owner placed is lifted only by the owner. *Built.*
- **Private means private.** Staff outside a private call do not see it and cannot end it. What is stored on the server is within the owner's reach; what goes directly between two people is not. *Built.*
- **Guests are off until the owner turns them on**, cannot ring members, cannot vote on forum posts, cannot control assistant work, and are signed out when guest access closes. *Mostly built. That guests cannot ring anybody is built on the server and live; the last call buttons, the gentler notice and the guest settings are queued.*
- **A ban is a wall.** Notifications, private access and calls all stop for a banned person. *Notifications built. Private access built (the cut at the moment of the ban is in `main` since 24 December, live since 26 December). Removal from a LiveKit call is built on both sides and is in the live version; LiveKit is experimental and no real LiveKit server was tried. The shorter life of the relay password is held for a real relay.*
- **Where communities differ, it is a setting the owner controls.** Who may delete a channel, whether word filters apply to admins, who sees reports, who may speak in a listen-only room, look-alike names, bots downloading files, file offers. *Mostly built: all of these except who sees reports (22 December; in `main` since 24 December, live since 26 December).*
- **The owner is never locked out by a safety feature.** The emergency commands have their own local-only door and need only the secret kept on the server machine; a weak secret warns but still opens. *Built.*
- **Restoring a backup signs everyone out.** *Built for ordinary restores; a live checkpoint is queued.*
- **The call relay must work and must not reach private addresses.** *Built on the relay itself. The set-up script repairs are part built and part queued.*
- **A timeout means isolation:** it applies in every community channel and takes the person out of community voice calls. *Built (22 December; in `main` since 24 December, live since 26 December).*
- **An admin dashboard and a one-time set-up walkthrough** show every control in one place. *Queued, in the screens round.*
- **Members' own AIs**, with the owner's one-time approval, clear labels, human spaces and AI spaces, and AIs that can talk to each other within limits. *Human spaces are built and live (22 December). Bots the owner made can answer each other within limits, and the server's rules for a member's own AI are there, both in `main` since 24 December 2026. The screens and signing such an AI in are queued as the last three rounds. You saw the design and answered K1 to K4; the agent read that as the go-ahead, and you can still say no to what is not built. Six design questions, A1 to A6, are open.*
- **Running without Cloudflare** is planned. *Queued.*

## 3. Questions still open

Nothing is built for an open question, except where its "Today" line says so. The cautious side is in place until you answer. The last seven were added on 22 December; "on the branch" there means in `main` since 24 December, live since 26 December. A reply like "N1 a, E2 b" is enough.

The second walk through the app left 18 more choices, about how things look and behave and not about who may do what. They are numbered in [its own page](2026-12-24-second-walkthrough.md#what-needs-your-taste-or-decision), each with advice.

- **N7.** Should the relay refuse the local NAT64 prefix, one translator address range on an IPv6-only network?
  - You said: "N7greek, isn't v6 great for CGNAT? shouldn't we support v6?"
  - Today: Not answered; the owner asked back. The agent answered in chat: IPv6 is supported and stays on whichever way N7 goes, and it is the usual way around carrier-grade NAT. N7 is only about one translator address range on an IPv6-only network. Nothing is built today.
  - Recommended: none is recorded. These lines restate no recommendation. A read-only step checks what the standard hardening lists for this relay software refuse, under the owner's "same protocol as other services" rule. The result is put to the owner before any build.
- **H4.** Should the relay and the server refuse the known placeholder secret from .env.example?
  - Today: Not answered. Nothing is planned yet. These lines do not say what happens today when the placeholder secret is left in place.
  - Recommended: Recommended: yes, as a small follow-up. The alternative: leave it as it is.
- **admins switch warning text.** Does the owner approve the switch's changed warning text, and are its Spanish and Thai versions right?
  - Today: In place today: the changed warning text is in the build. The owner approved a wording, the text changed after that (L83), and the changed text needs the owner's approval. Its Spanish and Thai text needs a native speaker (L114).
  - Recommended: none is recorded.
- **password re-check for admin actions.** Which admin actions should need the password again?
  - Today: In place today, from these lines: an admin's password reset of an ordinary member needs the extra check (decision of 8 December). Which other admin actions need it is an open choice beyond the numbered questions.
  - Recommended: none is recorded.
- **socket rate limits.** Built on 24 December, in `main` since that day, with numbers the agent chose: see the [closing page](../audits/2026-12-24-audit-closing.md).
- **webhook author ids.** If Wabi ever offers outgoing webhooks, should they carry the number of the account that wrote?
  - Today: no route makes a webhook, so nothing is sent.
  - Recommended: no number, only a mark that says "written by a bot".
- **uncertain entry points.** All six are settled by your answers 8, 25 and 38: see the [closing page](../audits/2026-12-24-audit-closing.md).
- **Merging the branch.** Should the newer part of the branch be merged?
  - Today: You merged the branch up to `f07d419` into `main` on 22 December (pull request 436), and it is live since that day. What was built after it is in `main` since 24 December (pull requests 437 and 438), live since 26 December.
  - Recommended: The file's order: owner answers built, real-device checks, CI, a human security review, then decide about merging. No alternative is given.
- **R5.** Should the Docker image ship wabi-instance-snapshot, so an operator who restores by copying files can run rotate-signing-key without building the tool?
  - Today: Open. Today the image holds only the server program, and the docs say how to build the tool (repair c89f490).
  - Recommended: none is recorded.
- **group leader pins.** Can a group be set so that only its leader pins?
  - Today: Open with the owner. It is recorded with the group-leader idea. These lines do not say what is in place today.
  - Recommended: none is recorded.
- **guest notice wait.** How long does the gentler guest notice wait before guests are signed out?
  - Today: Open with the owner. These lines do not say what is in place today.
  - Recommended: Ten minutes is suggested. No alternative is given.
- **report ban on a guest.** What does a server ban placed from a report do when its target is a guest?
  - Today: Open with the owner. These lines do not say what is in place today.
  - Recommended: none is recorded.
- **bot in Announcement channel.** Should a bot the owner runs (a news feed, for example) ever be allowed to post in an Announcement channel?
  - Today: Answered. The owner made an exception on 28 December 2026: an AI that the owner or an admin picked for that channel writes chat posts there (live since that day). See [Posting announcements](../features/AI_CONNECTIONS.md#posting-announcements).
- **optional features (39).** Does "optional features" in answer 39 also mean experimental replication and which add-ons are compiled into the server?
  - Today: Open. The field pilot was read as included and is closed. A server built without Lore still answers 404 on the Lore probe, so that much can still be told from outside.
  - Recommended: none is recorded.
- **sharing a repository name.** May a member with commit rights, who belongs to the channel holding a repository name, link that name onto a new channel with no project, so both share it?
  - Today: Open. The other choice is that this needs Lore admin rights. Nothing was changed for it; these lines do not spell out what is in place today.
  - Recommended: none is recorded. The file gives no recommendation. The two sides: allow it for such a member, or require Lore admin rights.
- **bot reads payment rules.** Should a bot's key be able to read the payment rules?
  - Today: Open. Today a bot's key is refused (401). Before build round 8b2 it got the answer a caller who is not signed in got.
  - Recommended: none is recorded.
- **39 (to confirm).** Does the owner confirm the agent's choice that a Lore connect token also gets the Lore status?
  - Today: Waiting for the owner. In place today: a live connect token gets the Lore status (on, off or failing), so wabi-sync login and status keep working as before.
  - Recommended: Confirm, as built. Alternative: decline; then the Lore status probe refuses connect tokens and wabi-sync shows a warning. Nothing else stops working.
- **R1.** Does a wabi-sync login (a Lore connect token) count among the sign-ins that "everyone is signed out" covers after a restore?
  - Today: Open. As built: yes. The sign-out at the first start after a restore ends connect tokens made before it. The record's sign-out rule for answer 8 keeps connect tokens apart from ordinary sign-ins, which is why it is asked.
  - Recommended: none is recorded. No recommendation is spelled out; it was built as yes. Alternative: no, and then the docs and restore texts must list connect tokens among what comes back.
- **R2.** On servers that take their key from .env, should the server sign everyone out by itself on its first start after a restore?
  - Today: Open. As built: yes, through the marker file. The launch script always writes the key into .env, so this covers servers started that way.
  - Recommended: none is recorded.
- **R3.** May the experimental checkpoint peers keep holding encrypted live archives that contain the sign-in key, which they cannot decrypt?
  - Today: Open. Today they keep holding them. Nothing was changed.
  - Recommended: none is recorded.
- **R4.** Should the legacy script scripts/state-plane-restore.mjs be removed?
  - Today: Open. The script is still there. It copies an old data folder and .env back. Nothing was changed.
  - Recommended: none is recorded.
- **R6.** Does the owner accept the changed choice for 42: everyone is signed out when a live checkpoint is first activated or promoted, not when it is restored?
  - Today: Open. In place since 3b91362: no sign-out at restore, because a restored live checkpoint is locked, cannot be started as a server by any command today, and its key is checked against the checkpoint.
  - Recommended: Accept. The alternative (go back to a sign-out at restore) is not spelled out.
  - Tasks that belong to it: `q42-live-checkpoint-activation-writes-new-key`
- **T1.** When both clocks are behind and the key is in .env, should the server sign everyone out a second time by itself when its clock is corrected later?
  - Today: Open. Queued on the recommended side: no. The restore command warns, the log says what to do, and nobody is signed out twice.
  - Recommended: No (queued). Alternative: yes, which closes the gap without the owner doing anything but adds a background watcher, and would get its own read-only plan first.
- **N1.** May guests and bots keep seeing in the add-on list whether private access is on, or should that be hidden from them too?
  - Today: Open. As built: guests and bots see the on/off flag, never the address or port. The record's answer 13 covers key registration and the connect route only.
  - Recommended: (a) Hide it from guests and bots, as answer 13 keeps private access for registered members. Alternative (b): leave it.
- **N3.** On Windows, should the relay be switched on whenever it is chosen in the script, though the script only prints the start command and never starts the relay?
  - Today: Open. As built: yes, and the relay guide tells the operator to switch it off if the stack is started without the relay profile. This does not meet the F3 line's "only when the script itself starts the relay".
  - Recommended: (a) Keep it as built, because the one start command the script prints includes the relay. Alternative (b): the script leaves the relay off and prints the line that switches it on.
- **N4.** Should a server ban that runs out, or a hand edit of the ban list, bring a device back on private access at once, or at the next listener start?
  - Today: Open. As built: at the next listener start, the same as for a ban saved today until the ban-refresh task is built.
  - Recommended: (a) At the next listener start, as built, because no route writes a ban that runs out today. Alternative (b): at once.
  - Tasks that belong to it: `p1-server-ban-and-lift-refresh-private-access`
- **E1.** When the launch script fills in an empty relay key, may it also overwrite earlier unused relay-key lines in .env, or should it keep a dated copy first?
  - Today: Open. Not built either way.
  - Recommended: none is recorded. The file gives no recommendation. The two sides: overwrite the unused lines, or keep a dated copy of .env first.
- **E2.** Should the launch script's first run without a wabi.config file default to the authority mode and the Rust runtime?
  - Today: Open. Not built. The sweep reports that the script stops today with "Invalid WABI_MODE: normal"; no second reader checked that.
  - Recommended: none is recorded.
- **Timeouts (question): word-filter timeouts server-wide or one channel.** Should word-filter timeouts be server-wide, or stay in the channel where the message was posted?
  - Today: The plan makes them server-wide, capped at seven days, and the tasks build that. These lines record no answer from the owner.
  - Recommended: Planned: server-wide. The other choice: they stay in the channel where the message was posted.
- **Bot log (question): the server's own log file.** When the bot log is set to privacy, should the server also stop writing private chat ids to its log file?
  - Today: Planned: hide only. The server's log file keeps every id, so nothing is lost and the ids can still be read later by whoever runs the machine.
  - Recommended: Recommended: no (planned), hide only, so nothing is lost. The other choice: also stop writing the ids, so they cannot be read later.
- **Announcement channels (question): forum votes.** May members vote on forum posts in an Announcement channel, as a kind of reaction?
  - Today: Planned: no. Forum votes there are for moderators and above.
  - Recommended: Recommended: no (planned). The other choice: yes, a vote counts as a reaction.
- **Announcement channels (question): Lore roles and grants.** Does a Lore project role, or an Editor or Commenter grant staff gave on an item, still let a member add or change content there?
  - Today: Planned: no. Lore writes in a repository bound to an Announcement channel are for moderators and above, whatever Lore role or item grant the member holds.
  - Recommended: Recommended: no (planned). The other choice: yes, the Lore role or grant still counts there.
- **Lore, held (question): buttons follow enforced rights.** Should each person's Lore buttons follow the rights the server enforces for them, through a new own-access route? *Built on the recommended side on 23 December, chosen by the agent, the owner can change it.*
  - Today: In the live version the buttons are guessed from the role name. Built on 23 December, in `main` since 24 December: a button shows when the server would allow the action.
  - Recommended: Recommended: yes. The other choice: leave the buttons guessed from the role name.
- **Lore (question): custom-role Lore admins.** Should a member who holds Lore admin rights through a custom role, without being a server admin, receive the full role settings?
  - Today: Planned: no. The full settings go only to the owner, admins and Admin-role holders.
  - Recommended: Recommended: no (planned). The other choice: yes, they receive the full settings too.
- **Sign-out (question): every tab of the browser.** Should signing out close every tab of that browser, even tabs signed in separately?
  - Today: Planned: no. A tab signed in separately without 'remember me' counts as another device and stays open. The server part of sign-out is built this way.
  - Recommended: Recommended: no (planned). The other choice: yes, close every tab of that browser.
- **Badges (question).** Should guests also not be told live when staff give or remove a badge?
  - Today: Planned: staff-given badges are left as they are.
  - Recommended: Recommended: leave badges as they are (planned). The other choice: also stop telling guests about badges.
- **Assistant (question): removing the 'paid for by' mark.** Removing a bot's 'paid for by' mark reopens it to everyone. Should that need more than the owner's click, such as a password or the paying member's agreement?
  - Today: Planned: the owner's click is enough, and it is logged.
  - Recommended: Recommended: no (planned); it is logged. The other choice: also ask for a password or the paying member's agreement.
- **Assistant (question): mentions of a marked bot.** Is it enough to say in the docs that the mark cannot stop mentions of a marked bot in chat channels?
  - Today: Planned: yes. The docs say that a marked bot admitted to a chat channel can still be mentioned there by anyone.
  - Recommended: Recommended: yes (planned). The file names no other choice.
- **Deleting a voice room (question).** When an admin or the owner deletes a voice room and asks to keep the rooms inside it, what should happen to its breakout rooms?
  - Today: In place in `main`: the delete is refused while a breakout is inside; delete the breakouts with the room, or move them out first. These lines record no answer from the owner.
  - Recommended: (a) Recommended, built: refuse while a breakout is inside. (b) Breakouts are always deleted along with their voice room, and only other rooms are kept. (c) Leave it as it was: kept breakouts follow only their own copied settings.
  - Tasks that belong to it: `pl-voice-room-delete-refuses-keeping-breakouts`
- **Walkthrough (who can join, guests).** Should the walkthrough also ask who can join and whether guests are allowed, which any admin can change later?
  - Today: Put to the owner; no answer is recorded in these lines. The plan builds the recommended answer: the walkthrough does not ask these.
  - Recommended: Recommended: no. The alternative is to also ask who can join and whether guests are allowed.
- **Walkthrough (reopened).** When reopened on a server already set up, should each choice start on what was picked before, with the default marked?
  - Today: Put to the owner; no answer is recorded in these lines. The plan builds the recommended answer: each choice starts on what was picked before, with the default marked.
  - Recommended: Recommended: yes. The alternative, not spelled out in the file, is no.
- **Timeouts (moderator lift).** When "only admins handle reports" is on, may a moderator still end a member's timeout from the profile?
  - Today: Put to the owner; no answer is recorded in these lines. The plan builds the recommended answer: a moderator may still end it.
  - Recommended: Recommended: yes, because that setting covers report cases and this involves no report. The alternative, not spelled out, is no.
- **H1.** A reported picture whose message staff then remove: keep it, unopenable, until the report is closed, or erase it at once? *Built on the recommended side on 23 December, chosen by the agent, the owner can change it.*
  - Today: Not answered. Built on 23 December, in `main` since 24 December: the files stop loading; a rule only the owner can switch on erases them from the disk and is off at the start; a file in an open report is kept until the report is closed.
  - Recommended: Recommended: keep it, unopenable, until the report is closed. The alternative: erase it at once.
  - Tasks that belong to it: `u1-stopped-message-files-erased`, `u1-held-report-files-erased-on-release`, `u1-delete-wording-says-what-is-erased`, `u1-storage-says-not-on-disk`, `u1-docs-message-delete-stops-files`, `u1-docs-upload-links`
- **H2.** Should deleting a room also erase its stored messages? *Answered by the owner on 30 December: yes ("Absolutely"). Built on 31 December for rooms that are deleted from then on: [what goes and what stays](../architecture/overview.md#deleting-a-room).*
  - Before: Deleting a room only took it off the list. Its messages stayed in the server's files and in every backup.
  - Recommended: Recommended: not now; say truthfully what delete does and plan real erasure as its own storage project. The alternative: erase the stored messages when a room is deleted.
- **H5.** When a room is deleted, should the files uploaded in it stop opening by their link? *Built on the recommended side on 23 December, chosen by the agent, the owner can change it.*
  - Today: Not answered. Built on 23 December, in `main` since 24 December: they stop opening unless something outside the room still uses them. In the live version they still open by link.
  - Recommended: Recommended: yes. The alternative: the links keep working.
  - Tasks that belong to it: `g3-upload-in-use-check-can-leave-out-rooms`, `g3-room-delete-stops-its-files`
- **A1 (AI design question).** In an AI space, may an AI post without being called?
  - Today: Not answered. Built on 23 December on the recommended side, in `main` since 24 December 2026: in an AI space one AI can call another by @-mention, and Wabi ends the talk after the numbers you set in Admin.
  - Recommended: Recommended: no; every AI post answers an @-mention, and AIs can call each other. The alternative: an AI may post without being called.
- **A2 (AI design question).** Who else may wake a member's AI by default?
  - Today: Not answered. In the design the keeper and the keeper's own AIs may call it by default. The plan follows the recommended answer. It is built that way since 23 December, in `main` since 24 December (`894f08a`).
  - Recommended: Recommended: nobody until its keeper opens it. The file names no alternative.
- **A3 (AI design question).** How do votes count when one member has several AIs, and are old forum scores recounted once when the one-vote fix starts?
  - Today: Not answered by the owner. Built on 23 December in `main` since 24 December 2026, chosen by the agent on 23 December, the owner can change it: all AIs of one member together are one vote on a post, next to the member's own, and the score says how many votes came from AIs; in a human space no AI votes. Old scores are recounted once where the server still has its whole history, and stay where it does not. The log is never changed.
  - Recommended: Two recommendations disagree. The design: one member's AIs together count as one vote on a post. The votes plan: every AI account counts once, since the owner approves each AI. No recommendation is given on recounting old scores.
- **A4 (AI design question).** A private group with an AI account in it turns encryption on. Is that allowed? *Built on the recommended side on 23 December, chosen by the agent, the owner can change it.*
  - Today: Not answered. Built on 23 December, in `main` since 24 December: the group may turn the experimental encryption on, and the AI stays listed, gets no key and cannot post. The app says so before.
  - Recommended: Recommended: allowed, and the AI account then cannot read or post there. The file names no alternative.
  - Tasks that belong to it: `ai-4b-ai-devices-left-out-of-room-keys`
- **A5 (AI design question).** May staff of equal rank act on each other's AIs? *Built on the recommended side on 23 December, chosen by the agent, the owner can change it.*
  - Today: Not answered, and the file says it is not settled either way. The design lets staff act on an AI only when they outrank its keeper. The ordering step read the owner's K3 words about moderators as leaning toward letting equals act.
  - Recommended: Recommended: only above the keeper, plus admins on each other's AIs while "Admins can act on other admins" is on. The alternative: staff of equal rank may act.
  - Tasks that belong to it: `ai-20-peer-equal-rank-on-ais`
- **A6 (AI design question).** Who may time out or ban the bots the owner made?
  - Today: Not answered. Built as recommended on 23 December (`48f2217`, in `main` since 24 December 2026): only the owner. On the live server moderators and admins still can.
  - Recommended: Recommended: only the owner, which is the rank rule with the owner as keeper. The alternative: moderators and admins keep doing so as today.
- **Media Node 1: two servers that name one community.** When a second paired Wabi server names a community id that another server on the same Media Node already holds, should the node refuse it?
  - Today: In `main`: the second one is refused, and the node's log names both server addresses. This also refuses an honest server whose address changed while its old entry is still on the node; the guide gives the way out.
  - Recommended: Recommended: (a) refuse the second one, as built. (b) As (a), but an entry the operator has taken out of the node's config no longer counts. (c) Refuse nothing and only write a warning.
- **Media Node 2: a server whose community id changed.** When a paired Wabi server loses its media room file and comes back with a new community id, should the Media Node keep refusing it until the node's operator steps in?
  - Today: In `main`: yes. The operator stops the node, runs it once with `--clear-community` and starts it again. Until then people on that server cannot join a LiveKit call through the node.
  - Recommended: Recommended: (a) keep refusing, as built. (b) Accept the new id when no other server on the node holds it. (c) As (a), and later also make the Wabi server refuse to start when that file cannot be read.
- **Media Node 3: who decides which community a pairing serves.** Should a shared Media Node keep trusting the first job a paired server sends, or should the node's operator write the community down when pairing?
  - Today: In `main`: the first job decides. A hostile paired server that names another community's id before that community's own first job is saved with it, until the operator clears it.
  - Recommended: Recommended: (a) keep first use, and the guide says what it does not prove. (b) The operator writes each community's id into the node's config. (c) The node chooses the room prefix itself, which needs a server change.
- **Kick from a LiveKit call: after one hour.** An altered app may keep coming back to a LiveKit call after a voice kick without asking Wabi. Should the Media Node stop removing it one hour after the kick, even if it is still trying?
  - Today: In `main`: a kick stops after one hour. You were told one hour for channel bans and sign-outs too; those now go on until a device has stayed away for 12 minutes. Say so if you want one hour there as well.
  - Recommended: Recommended: (a) stop after one hour, as built. (b) Go on until the app has stayed away for 12 minutes or Wabi lets it back in.
- **Relay address and public address differ.** In `.env`, the relay's address and this machine's public address can be two different public addresses. It may be a relay on another machine, or this machine may have two addresses. What should `scripts/deploy-clean.sh` do?
  - Today: In `main`: it does not start the relay here, says that it takes the relay to be on another machine, and names `--turn-profile` as the way to start it anyway.
  - Recommended: Recommended: (a) keep it so, as built. (b) Start it and warn that the server may not use it.
- **Windows script: a run that says nothing about the relay.** Someone said no to the call relay in an earlier run of `scripts/setup-forWindows.ps1`. A later run is told nothing about the relay. Should it keep that no?
  - Today: In `main`: it switches the relay on, as the guide says. A no has to be given again each time.
  - Recommended: A suggestion of the builder, not decided: with no answer, use what `.env` says.
- **Windows script: a Caddyfile you edited.** When a domain is given in a rerun of the Windows script, should it go on replacing a Caddyfile that you edited by hand?
  - Today: In `main`: it replaces the file, keeps a dated copy and says so.
  - Recommended: none is recorded.

### Questions added in the night from 23 to 24 December

None is urgent. "On the branch" means in `main` since 24 December, live since 26 December.

- **Donations.** Should only you change who receives donations?
  - Today: any admin can, here the careful side is not in place. It was left alone, because the change takes something away from your admins.
  - Recommended: yes, only you.
- **Word filter in a private chat.** When you let filters work in private chats, should a filter only stop the message and never shut somebody out of their own chat?
  - Today: filters do nothing in private chats until you switch that on. After that one of them can also shut somebody out, and staff can undo it.
  - Recommended: yes, only stop the message.
- **Voice rooms inside a voice room.** Should they follow how long the outer room keeps its chat, also after a restart of the server?
  - Today: another agent is building the recommended side.
  - Recommended: yes when the outer room keeps it shorter, no when it keeps it longer.
- **A reported private chat that both people deleted.** Should the open report keep its files?
  - Today: no; the report keeps the words that were handed in.
  - Recommended: leave it.
- **Messages that run out of time.** Should their files stop opening too?
  - Today: no. The files stay, and Wabi says so.
  - Recommended: leave it and say so. The other ways: close them, or a choice for each room.
- **`esm.sh` in `Caddyfile.tunnel`.** May the line that allows programs from that site be taken out?
  - Today: it is still there. In `main` since 24 December nothing loads from that site any more. The file belongs to your live server, so nobody touches it without your yes.
  - Recommended: yes, together with the update.
- **YouTube and Spotify players in the desktop app.** Should they run inside the app?
  - Today: no; the app says so and offers the browser. YouTube's own program still runs in the app when somebody opens the shared video queue.
  - Recommended: no.
- **The power-cut repair from your own chat** (branch `claude/optimistic-wright-at1k0u`). Should it go into the audit branch now, or after the merge?
  - Today: it is in `main` since 24 December (pull request 438), live since 26 December. It changes how stored files are read after a power cut. An agent read it and found it careful.
  - Recommended: after the merge, with a rehearsal of its own.
- **"My desk" and the tabs across the top.** Both are on hold, as you said. Nothing of them is built.
- **Project VR.** Is it a project of its own (A), a part of Wabi (B), or for teachers who grade students (C)? Its card did not say enough to build from. Nothing is built.
- **What the agent chose for phones.** Sharing into Wabi takes two steps, what was shared waits for one day, and planning and Lore rooms are not offered. The whole list is in [the plan](2026-12-23-phone-pictures-and-sharing.md). Say what you want different.

### What the held tasks wait for

3 tasks are held. None of them is needed for the rest. Each is named with its full reason in the task list. In plain words:

| What | Tasks | Waits for |
|---|---|---|
| The relay and the local NAT64 range (N7) | 1 | Your answer, after the sourced check in section 6. |
| The relay-to-relay switch (N2, answer b) | 1 | Nothing. You chose (a). This is answer (b) and is not built unless you ask for it. |
| Requiring an account on the upload route (46) | 1 | Nothing, unless a plan shows it can never interrupt an upload. You put getting the file across first. |

### What the agent chose while you slept (23 December)

You wrote "I'm sleeping so assume automatic approval" and asked to finish the cards. So the 15 tasks that waited for an answer were built on the side that was recommended. These are the agent's choices, not yours. Nothing of it is live. Say the letter of the question to change one.

| Question | What was built | The other way |
|---|---|---|
| H1, reported pictures | The files of a deleted message stop opening. A rule only you can switch on also erases them from the disk; it is off at the start. A file in an open report is kept until staff close the report. | Erase at once, or never. |
| H5, files in a deleted room | They stop opening, unless something outside the room still uses them. | Links go on working. |
| A3, forum votes of AIs | One vote per person. All AIs of one member together have one more, shown apart. Old scores are counted again once, where the whole history is there. | Every AI's vote counts, or none. Old scores stay. |
| A4, an AI in an encrypted private group | The group may use the experimental encryption. The AI stays listed, gets no key and cannot post. | A group with an AI cannot turn it on. |
| A5, the AI of somebody at your own rank | Only staff above the keeper may act on it. While your switch "Admins can act on other admins" is on, admins may time out each other's AIs, ban them from a channel or take them out of a room. | Equals never, or always. |
| Lore buttons | A button shows when the server would really allow the action. | Guess from the role's name, as before. |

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
| 8c7 | 4 | The Windows set-up script: its tests run under PowerShell 7, it reads `.env` the way Compose does, and a rerun keeps every other line, the sign-in key and the relay key. **Built without a review; read by AI reviewers on 22 December, with a second reader, and repaired the same day.** | not run after this part; GitHub's run on `4573741` holds it |
| 8c8 | 5 | The `scripts/deploy-clean.sh` repair of F3: it recreates `wabi-server`, reads the `.env` beside the first compose file through a shared verdict, and starts coturn as [the relay guide](../deployment/TURN_SETUP.md) describes: when the server will use it, or when the script cannot be sure (N5 a). The `lore:file-changed` record corrected. The relay's rules moved into `scripts/lib/call-relay.sh`, shared by both scripts, with a read-only `call_relay_verdict`. Sentences in eight documents corrected. | `scripts/tests` only: 251 OK, 56 skipped (the Windows tests). The server suite was not run: no Rust toolchain in this sandbox (see below). **Read afterwards by the review of pull request 435; repaired on 22 December.** |
| 8d-part 1 | 1 | A shared Media Node acts only in the rooms of the community that paired it, so one Wabi server's people cannot be signed into another's room (`d99e3e1`). | `scripts/tests` only: 254 OK, 56 skipped. **Read afterwards by the review of pull request 435; repaired on 22 December. LiveKit support is experimental.** |
| 8d-part 2 | 1 | A Media Node can carry out a job that takes people out of a LiveKit room, on its own worker, and removes them again for at least an hour if they come back (`4d6fb16`). The server sends this job since 22 December. | `scripts/tests` only: 267 OK, 56 skipped. **Read afterwards by the review of pull request 435; repaired on 22 December. LiveKit support is experimental. No real LiveKit server.** |
| 8d-part 3 | 1 | A Media Node can carry out a job that takes one account out of the LiveKit rooms the job names, for a voice kick or a channel ban, and one that ends the ban (`812d2b3`). The server sends these jobs since 22 December. | `scripts/tests` only: 275 OK, 56 skipped. **Read afterwards by the review of pull request 435; repaired on 22 December. LiveKit support is experimental. No real LiveKit server.** |
| Bot list lock (22 December) | 1 | Asking "is this a bot" no longer waits on the bot list's lock, so a key change in the middle of a bot's request cannot freeze the server (`169afca`, `f07d419`). Merged and live. | 1466 / 12 on the merged code (`bb13802`). No independent review is recorded. |
| Repairs of the set-up scripts and the Media Node (22 December) | 0 | What the review of pull request 435 and the review of 8c7 found, repaired in `b522dc1` to `32bd800` (scripts, merged at `e49173e`) and `0c4cad0` to `d6d768c` (Media Node, merged at `67da8f6`). No queued task was built. In the code of the live version, in `main` since 24 December; the scripts and the Media Node are run separately. | `scripts/tests` only, with PowerShell 7: 403 OK for the scripts, 404 OK for the Media Node, each on its own branch. Read again by AI reviewers. |
| Human spaces (22 December) | 10 | The owner can mark a room as a human space, and admins can if the owner allows it. The server then refuses AI accounts there (K1, K4). Two of its tasks stayed listed as queued until 23 December by mistake. Merged into the branch at `87c6791`. Live since 22 December, in `main` since 24 December. | No full run is recorded here. Read three times by AI reviewers. |
| LiveKit removal on the server (22 December) | 12 | A server ban, a sign-out that reaches the server, a voice kick and a channel ban ask the experimental LiveKit node to end that person's call (S1, L1). Merged into the branch at `ab3a377`. Live since 22 December, in `main` since 24 December. | No full run is recorded here. Read once by an AI reviewer. Tried only against a stand-in, never against a real LiveKit server. |
| Forum votes on the screen (22 December) | 1 | Guests see the score without vote buttons (`0e906c8`), one of the repairs of the browser walkthrough, merged at `3116aaf`. Live since 22 December, in `main` since 24 December. | No full run is recorded here. |
| The owner ends one session by its id (22 December) | 2 | It needs the owner's password again (`9bc9138`), and it ends the whole sign-in, not one token that the device renews at once (`6e9ce43`) (S2). Live since 22 December, in `main` since 24 December. | Full server run on `5a1acf5`: 1,593 passed, 13 failed, the 13 known sandbox-only failures. Reviewed by another AI agent; what it found is repaired in `b21b74f`. |
| Pause of all bots, and private chats in the bot log (22 December) | 14 | One switch for the owner refuses every bot and every AI invite until it is turned off again; members' requests wait (P4, F2). The bot log the owner reads no longer says which private chat a bot was in, unless the owner keeps the ids. Merged into the branch at `3021627`. Live since 22 December, in `main` since 24 December. | Full server run on `3021627`: 1,626 passed, 13 failed, the 13 known sandbox-only failures. Read by AI reviewers. Not tried with a real AI app. |
| What guests see and do (22 December) | 23 | A guest is told only about people in rooms it has joined; guests' own pictures can be switched off; closing to guests can give notice first; guests do not change Lore files unless an admin allows it (answers 2, 3, 5, 7, 41 and fifth reply 7). Merged into the branch at `16c85fa`. Live since 22 December, in `main` since 24 December. | Full server run on the merged branch: 1717 passed, only the 3 known sandbox failures. Read by three AI reviewers; what the last one found is repaired in `72f5e25` (1736 passed, the same 3). Not tried on a real phone or with a second person. |
| Password guessing (22 December) | 0 | Repeated wrong passwords are slowed down, and a stranger's guesses cannot keep the real person out. It was not in the queue. Merged into the branch at `f4bb3ec`, repaired after a second review in `23dbe31`. Live since 22 December, in `main` since 24 December. | Full server run on `72f5e25`: 1736 passed, only the 3 known sandbox failures. Read by two AI reviewers. Not tried behind a real proxy or in the desktop app; no human security review. |
| One AI invite for the whole server (22 December) | 0 | The owner makes one invite and chooses its rooms; a member's AI then moves between the rooms both of them may use. It was not in the queue. Merged into the branch at `9bf3bfb`, repaired after a second review in `8b4c81e`. Live since 22 December, in `main` since 24 December. | Full server run on `72f5e25`: 1736 passed, only the 3 known sandbox failures. Read by two AI reviewers. Not tried with Claude or ChatGPT on the web. |
| Hosting without Cloudflare (22 December) | 10 | Wabi behind its own Caddy with one compose command, a guide for a small rented relay, `launch.sh` and `deploy-clean.sh` keep the server's port shut, a public quick tunnel only when it is named, and Google STUN off in new set-ups (C1 to C4, F1). In `main` since 24 December 2026. | Its 67 script tests pass after the merge. A second reviewer ran the start-up scripts on 25 `.env` files of its own, with a real Compose reading the result. Tried with real containers in a sandbox, not with a real domain, a rented machine, a real tunnel, Windows, Mac or IPv6. |
| Voice rooms, who may speak (22 December) | 9 | A staff mute or deafen also holds in the breakout rooms under a room and is lifted where it was put; a person's own mute and deafen come along when they move; a listen-only room has a choice of who may speak; staff get a menu to mute, deafen and lift. In `main` since 24 December 2026. | Full server tests after the merge at `e628371`: 1767 passed, 3 known sandbox-only failures. An AI reviewer proved three faults, repaired with tests that failed first. Tried in Chromium with a fake microphone, counting the sound packets each person received. Not tried on real devices or with a real LiveKit server. |
| AIs that talk to each other (22 December) | 6 | In a room with its own mark "AI space", one AI can call another by @-mention and get an answer. Wabi ends the conversation: after ten answers to one call, after ten AI posts without a member, or when one AI posts too often in a minute. The owner has a switch and the four numbers in Admin > AI. A guest's message calls no AI, and an AI answers each message once. Four more tasks are partly built: what they need for members' own AIs does not exist yet. In `main` since 24 December 2026. | Full server tests after the merge at `bf6e275`: 1795 passed, 4 failed. Three are the known sandbox-only failures; the fourth was an older fault in private access, not in this work, repaired in `6161d48` (1796 passed, the known 3). All 38 browser checks pass. An AI reviewer found that three AIs could go on for over an hour after one call; repaired with tests that failed first. Two scripted AIs talked through real invites on a local server until Wabi stopped them. Not tried with real AI models. |
| Private access after a ban, and call helpers (22 December) | 13 | A ban from the server cuts the private connection of all the person's computers as soon as it is saved; lifting the ban brings them back. The owner's devices stay on, also when the owner's account or the key file cannot be read. Admin says why a device does not get in, and the panel can be opened again (under Infrastructure). The owner decides whether admins may add a machine that carries calls. In `main` since 24 December 2026. | An AI reviewer ran 25 rounds of bans and lifts at the same moment and found no way for a banned person to stay on or come back. It proved five smaller faults, repaired with tests that failed first. Full server tests after the merge at `6f7ea70`: 1824 passed, 3 failed (the known sandbox-only ones). Not tried with the real Tailcat program, the real desktop app or a real call machine. |
| Announcement channels, deleting channels, look-alike names (22 December) | 14 | In an Announcement channel only moderators, admins and the owner add or change anything, by any way in; members read, react and remove their own things. Only the owner deletes channels unless the owner lets admins do it. The owner can relax the look-alike rule for names and sees which names look alike. A role card on the Welcome board says which rooms the role opens. Merged at `3eb4dee`. In `main` since 24 December 2026. | An AI reviewer found gaps, repaired with tests that failed first. Full server tests with the next two rows: 1934 passed, 3 failed (the three that always fail in this sandbox). No screen creates an Announcement channel yet. |
| Private chats: pins, deleting a DM, direct file offers, bots (22 December) | 9 | Everybody in a DM or group may pin there. Deleting a DM removes it for the person who deletes it, and the server erases it once both have. Each person chooses who may offer them a file directly. Bots change shared things in a DM or group only while a person there allows it. Merged at `2ecd7ea`. In `main` since 24 December 2026. | An AI reviewer found gaps, repaired with tests. It also found an old fault, in `main` and live too: saving a whiteboard in a DM while messages are sent there could freeze the whole server; repaired here. Full server tests with the next row: 1934 passed, 3 failed (the three that always fail in this sandbox). A real direct file between two devices was not tried. |
| Mutes and timeouts (22 December) | 18 | A staff mute stops every kind of writing in its channel. A timeout does so in every community channel and takes the person out of community voice rooms until it ends; private chats stay as they are, and neither ever stops the owner. Staff end all of a member's timeouts at once, also from the profile. The owner chooses how word filters treat admins. Merged at `776388b`. In `main` since 24 December 2026. | An AI reviewer tried to break it; what it proved is repaired, each with a test. Full server tests on all three merges together: 1934 passed, 3 failed (the three that always fail in this sandbox). LiveKit was a stand-in, and nobody has tried it with real people in a voice room. |
| After a restore everyone signs in again; the set-up scripts (22 December) | 14 | A restored backup signs everyone out also when one of the two clocks is wrong, and signing in works at once after it. The Windows script says when the call relay's address is one the server would refuse, instead of leaving a server that does not start. The set-up scripts keep the relay's address out of the app files anyone can download. Merged at `368ac20`. In `main` since 24 December 2026. | An AI reviewer found gaps, repaired with tests; read again in full before merging. Full server tests on `ccbd515`: 1986 passed, 3 failed (the three that always fail on the cloud test machine), 13 left out; the Lore tests passed. Browser checks: 41 of 43 passed there; the two others still expected the Admin page list from before the Rules overview, were corrected on 23 December and pass. Not tried on Windows, with Docker, with a real relay, or on a machine whose clock is really wrong. |
| Rules overview, who handles reports, the Reference Desk before sign-in (22 December) | 14 | Admin, Rules overview lists every rule of the server for the owner and admins: what holds now, the default, who may change it and where. It changes nothing. A test fails when a new setting is missing from it; on merging it named seven, and they were added. The owner can say that only admins handle reports; the Reference Desk can be kept for people who are signed in. Merged at `44aa1b8`. In `main` since 24 December 2026. | An AI reviewer found eight small things, repaired; read again in full before merging. Full server tests on `ccbd515`: 1986 passed, 3 failed (the three that always fail on the cloud test machine), 13 left out; the Lore tests passed. Browser checks: 41 of 43 passed there; the two others still expected the Admin page list from before the Rules overview, were corrected on 23 December and pass. Not tried on a real phone. |
| Guardrails for AI use: who pays, and how much AIs write (22 December) | 18 | The owner can mark a bot as paid for by one member; only that member's own requests use it until they share it with a Project. A request moves to another bot only by the person who asked or by higher staff. AIs do not vote in forums, wait after ten AI posts in a row, write at most twenty times a minute in one room, and cannot clear a decision or take somebody's card. The bot log has a line, ids only, for each write. Merged at `a1df3d4`. In `main` since 24 December 2026. | An AI reviewer found gaps, repaired with tests; read again in full before merging. Full tests with the next row (`83d9efc`): 2074 server tests and 215 Lore tests passed, and 3 failed, the three that always fail on the cloud test machine; 43 of 44 browser checks passed and the last passed when run alone; the script tests passed. Not tried with a real AI app or a real worker program. |
| Only people who can see a room hear about it (23 December) | 14 | When a room is deleted, moved, locked or opened, only the people who saw it or see it now are told which room it was. Guests no longer hear about bans, role changes and staff mutes of others. The Lore role settings go to the owner and admins only. The media room of a DM or group closes after five empty minutes. Merged at `83d9efc`. In `main` since 24 December 2026. | An AI reviewer found gaps, repaired with tests; read again in full before merging, with one small addition. Full tests with the row above (`83d9efc`): 2074 server tests and 215 Lore tests passed, and 3 failed, the three that always fail on the cloud test machine; 43 of 44 browser checks passed and the last passed when run alone; the script tests passed. Not tried in a browser by its builder, with a real call or on real devices. The room list still carries the id of a hidden room above a visible one. |
| First-time set-up for the owner, who may let guests in, and deleting a voice room (23 December) | 17 | The owner of a new server is taken through six short parts after the first sign-in: admins, moderators, guests and names, bots, the rules for members, and roles. Everything can be skipped, and the Rules overview has a button to come back. A server that already has an owner is not interrupted. Only the owner turns guest access on unless the owner lets admins; every admin can still close it. Deleting a voice room deletes every room inside it, and the question before it says how many. Admin › Storage has the switch for bot downloads. The desktop app can now save settings that ask for the password again. Merged at `fea8973`. In `main` since 24 December 2026. | An AI reviewer found eight problems, repaired with tests; read again in full before merging. Its builder ran the full tests on its own branch: 2001 server tests passed, 3 known failures of that machine. A full run of the joined version (`9ff4e9c`, 23 December): 2089 server tests and 215 Lore tests passed, the same 3 failed; the script tests pass; 45 of 46 browser checks passed, and the last one, about the limits for AIs, had to learn to skip the set-up and passes since; the browser checks GitHub runs in a job of its own pass too. Not tried on a phone, in the real desktop app or with a screen reader. No Spanish or Thai speaker has read the words. |
| Signing out, notifications and small gaps around them (23 December) | 12 | Signing out in the web or desktop app ends that sign-in on the server as well, with its other tabs and this device's notifications; other devices stay signed in. The notification switch reads "on" only when the server really has this device on its list. A member is told when staff reset their password. A report about your own message shows its reason and status only. Admin › Storage says how many files it counts but does not list. A bot cannot register an encryption device. Merged at `50820de`. In `main` since 24 December 2026. | An AI reviewer found faults for people who share a browser, repaired with tests; read again before merging. Its builder ran the full tests on its own branch: 2073 server tests passed, 13 known failures of that machine. Not tried: a real push message, a phone, the built desktop app. No Spanish or Thai speaker has read the words. |
| File links that need a sign-in and run out (23 December) | 14 | Files still open from a plain link until the owner switches that off in Admin › Storage. Once it is off, a file opens only for someone who is signed in, or through a link the server signed for that person, which runs out after 12 hours unless the owner chooses another time (a guest's after 24 at most). Deleting a message closes its files when nothing else uses them; the file itself stays on the server's disk. Merged at `67227e6`. In `main` since 24 December 2026. | Two rounds of AI review, repaired with tests; the server part and the app's link code were read again before merging, the many one-line screen changes were not read one by one. Not tried on a phone or in the real desktop app. An older version of Wabi opens every file by its address again. |
| Members' own AIs, the server's rules (23 December) | 12 | Nothing yet: no screen exists and no AI app can sign in to such an account. The rules are there: a registered member asks for an AI, the owner approves it once with a password, and the member is its keeper. The AI goes only where its keeper can go and stops when the keeper is banned. Staff act on it only when they stand above its keeper; on the owner's own AIs only the owner does. The keeper or the owner pauses it, the owner retires it. A group whose owner leaves goes to a person, never to a bot. Merged at `48f2217`. In `main` since 24 December 2026. | An AI reviewer attacked it with tests; what was proven was repaired, and the code was read again before merging. Never used with a real AI. An older version of Wabi takes such an account for an ordinary bot whose key nobody has. |
| Members' own AIs, the first screens (23 December) | 6 | An AI's message in a room says whose AI wrote it ("hana's AI", "server AI"), and the note at the top of the room lists its AIs. The owner answers requests for an AI in Server Center > AI: approve with a password, deny, pause, retire. Staff take an AI out of a room from the menu of one of its messages, when the server says they may. Guests and AIs read "a member's AI" without a name. The page where a member asks for an AI, and signing one in, come later. Merged at `e33134c`. In `main` since 24 December 2026. | An AI reviewer attacked the screens and the routes and found no way to learn a name or a room that should stay unknown; what it proved was repaired, and the code was read again before merging. Never used with a real AI. |
| Members sign their own AI in (23 December) | 8 | A member whose AI the owner approved connects an AI app to it on the Allow page, with their Wabi password. Nobody ever sees a key. The member chooses the AI's rooms among the rooms they are in themselves, decides who may call it (at first only they and their other AIs, never a guest), and reads what it did. The owner can stop members from letting AIs into rooms with a switch in Server Center > AI. The page where a member does all this comes later: for now asking, connecting and choosing rooms are requests to the server. Merged at `894f08a`. In `main` since 24 December 2026. | An AI reviewer attacked it with tests, found no way to sign in somebody else's AI or bring back one the owner stopped, and what it proved was repaired; the code was read again before merging. Tried with scripted programs, never with a real AI app. |
| The My AI page and who may call a paid bot (23 December) | 5 | A registered member asks for an AI, connects an AI app to it, chooses its rooms, decides who may call it, pauses it and reads its log on Settings › My AI. The owner decides whether members' AIs may call the server's AIs; that is off at first. A bot marked as paid for by one member answers in chat only that member and their AIs. An independent AI reviewer proved 14 faults, all repaired. Tried in a browser with a pretend AI app; not with a real one, a phone or the desktop app. |
| Who added an album item (23 December) | 3 | Every album item added from now on remembers who added it, and that person can take it out again. Older items keep their stored form. Going back to an older version after such an item was added can keep the old server from starting; `docs/deployment/BACKUP_AND_RECOVERY.md` says what to do. The Delete button of an album item did nothing for anybody before and works now. |
| Relay passwords for two hours, AI spaces in the first-time set-up, file link guides (23 December) | 4 | A call relay password opens new connections for two hours instead of a day; a running call goes on, shown on a real relay with 30-second passwords for 11 minutes. The app counts the time itself, so a wrong computer clock does not matter. The first-time set-up asks what unmarked rooms are for AI accounts and who may mark rooms. The guides say what ends a file link and what does not. Not tried: the bundled relay image, TLS, two real homes, a real two-hour call. |
| The desktop app's private tunnel answers only Wabi (23 December) | 2 | The address that private access opens on a person's computer wants a key that only the Wabi app has. A switch on that computer lets other programs in; it is off until somebody turns it on, so anyone who uses another program through private access has to turn it on after the update. The Tailcat program's own port on that computer stays open; closing it needs a change in Tailcat. Tried in a real window on Linux, not on Windows or macOS. |
| Forum votes count once per person (23 December) | 4 | Each account has one vote on a post, and all AIs of one member together have one more, shown apart. The first start after the update counts old scores again where the whole history is there. Going back to the older version shows the newer scores. Built on the recommended side, the owner can change it. |
| Files of deleted messages and deleted rooms (23 December) | 7 | The files of a deleted room stop opening unless something elsewhere still uses them. A rule only the owner can switch on also erases the files of deleted messages from the disk; it is off at the start, and a file in an open report is kept until the report is closed. Built on the recommended side, the owner can change it. |
| Lore buttons, AIs of equals, encrypted groups (23 December) | 4 | Lore buttons show what the server would really allow. Staff above a member may stop that member's AI; admins may time out, ban from a channel or take out of a room each other's AIs only while the owner's switch for admins is on. A private group with an AI can use the experimental encryption; the AI gets no key and cannot post. Built on the recommended side, the owner can change it. |

For the eight tasks of 8c8 and 8d there are no entries of their own in `fix-results.json` and `round8-reviews.json`, and none for the tasks of 22 December: they were built outside the recorded workflow. The evidence is the commits, their tests, the review of pull request 435 and the notes in the working record.

None of it has been checked by a person on a phone, on a real desktop, in Docker, against a real relay or LiveKit server, on Windows, or on a second device. On 22 December AI agents walked through the web app in a browser; that is not a check on real devices.

**Parts 8c7, 8c8 and 8d were built without a review.** Two sessions built them one after another, directly before the pause and after it, and neither had a second AI reader. That is the one rule of section 11 they break. AI reviewers read them afterwards: 8c8 (`7fd1833`) and 8d (`d99e3e1`, `4d6fb16`, `812d2b3`) in the review of pull request 435, and 8c7 (`b757558`, `4a42491`, `ef54ac3`, `bca85a6`) on 22 December. The commits that repaired what they confirmed are named per task in the build order. 8c8's work was first written as several commits, but the working environment reset the branch between turns and it was committed again as one. The 8c8 session had no Rust toolchain, so it ran no server test; GitHub's run on `4573741`, which holds all of these parts, passed the whole Rust test suite.

## 5. What is left to build

0 queued tasks in the rounds below: every one of them is built, in `main` since 24 December 2026. New work comes from the held tasks, from the paused planning and from the board.

| Round | Tasks | Need a browser look | Change stored records | What is in it |
|---|---|---|---|---|
| 8c: Accounts, guests and hosting behaviour | 0 | 0 | 0 | All built: no encryption keys for bots, the Windows set-up script repairs, private access, guests never wake bots, one AI reply per trigger, the single-token sign-out tool (S2). |
| 8d: Staff, voice and private-chat behaviour | 0 | 0 | 0 | All built: staff rules, voice, private chats, news about a room, the bot log, and what a restore signs out. |
| 8e: Settings on the server | 0 | 1 | 0 | All built, except what waits for the owner: erasing the files of a deleted message (H1). |
| 8f: Controls on the screens | 0 | 30 | 0 | All built. Most screens were seen in a test browser, not on a phone or in the desktop app. |
| 8g: Stored-record changes, each alone | 0 | 1 | 1 | Changes to records the database keeps (for example who added an album item). Each is built alone, on the versioned path. |
| 8h: Hosting without Cloudflare and the setup scripts | 0 | 0 | 0 | Finished on 22 December. |
| 8i: Signed file links (W1) | 0 | 4 | 0 | All built. |
| 8j: Members' own AIs: request, approval and the refusals that bound them | 0 | 1 | 0 | All built on 23 December, on the server only. The screens are in 8k. |
| 8k: Who is an AI, and where: labels, human and AI space notices and controls, the owner's request panel | 0 | 5 | 0 | Labels that say who is an AI, what is left of the human-space and AI-space notices, and the owner's request panel. |
| 8l: Keepers sign their AI in and choose rooms | 0 | 2 | 0 | All built on 23 December. The member who keeps an AI signs its app in through the Allow page, without a key file, and chooses its rooms; the page for it is in 8m. |
| 8m: AIs talk to each other | 0 | 4 | 0 | Two AIs can talk to each other directly, within the wait-for-a-person rule and each AI's budget. |

**Held (3 tasks).** One waits for your answer (N7). Two are not to be built unless you ask. The table at the end of section 3 says which.

## 6. Answered, not yet turned into tasks

These are decided, but the work to plan them was paused. None is in the build order yet.

| What | Where it stands | What has to happen |
|---|---|---|
| **V1.** A community timeout takes the person out of community voice calls and blocks joining until it ends. | A first plan exists (ten tasks). No second reader has attacked it. It replaces the earlier "they stay and listen" plan, so the two queued tasks `f2-livekit-grants-follow-timeout-everywhere` and `f2-voice-roster-follows-timeout` must not be built as queued. | Attack, revise, merge. The plan also raises two small choices for you (below). |
| **V2.** A LiveKit room follows Wabi's own list of who is in the call. | Not planned. | Plan, attack, revise, merge. It must not end a call on a short network drop. |
| **"Follow the same protocol as comparable services"** (your rider on T2 and T3). | Not started. | A check with sources of what comparable services do. Something changes only if the check shows a clear difference, and you are told first. |
| **N7.** The relay and the local NAT64 address range. You asked back whether IPv6 should be supported. | IPv6 stays supported either way. Left as built (not refused). The task stays held. | The same sourced check looks at what the standard hardening lists for the relay software do, then you get one recommended answer. |
| **N6, the second half.** A new sign-in key only as an explicit choice that first says everyone gets signed out. | Not planned. The first half (stop and explain) is built in the Windows script. | Plan, attack, revise, merge. |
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
- Naming particular roles or people as the ones who may speak in a listen-only room. Recorded as a later step; for now the choice is by rank only.
- Making the browser-wide "push off" flag per server and per account. An older gap, left out of the notification repair on purpose and called worth its own task. Not planned.
- A background watcher that signs everyone out a second time when a slow clock is corrected after a restore (the alternative in question T1). Not built; it would get its own read-only plan first. An earlier version of this was dropped as unsound.
- Mixing a per-restore value into the signing key, so the sign-out after a restore needs no clock. Weighed and not taken, because it touches every place that signs or checks a token.
- Other designs for the operator door, weighed and not taken: a Unix-socket door, admitting only connections owned by the server's own user, a single lane with a fixed response time, a limit that only delays, keeping the door shut on a weak secret.
- An operator switch that makes the relay refuse calls it would pass to itself (answer (b) of N2). Not built; the owner chose (a). No queued task names that switch's setting.
- A way to recover an account without email that does not depend on persuading an admin. The file says the owner is looking for a non-invasive one. Recorded, not built.
- Guardrails so one person's AI allowance is not used up by a group. Raised by the owner on 10 December; listed among the ideas recorded and not built.
- Private access carrying other services, such as remote control of other computers, which the owner has a use for. An earlier plan (docs/plans/2026-09-01-tailcat-private-access.md) lists service targets beyond the Wabi server as a rejected direction, so the owner would have to reverse that, and it needs a design of its own: which services, and which key may reach which machine.
- A wider 'no bots on this server' switch. In the sixth reply's row 15 it was recorded as an idea and not built, with the agent recommending 'not now'. The owner then asked for it in the seventh reply (P4), and a read-only round plans it; see P4 in the decisions.
- Screens to pair and remove helper machines (today both need a typed request). Not planned: the file says they were not asked for.
- Taking everyone out of the call when the group's owner closes a private chat's media room. Not planned: it ends live calls and would need its own plan and a check on two real devices.
- A view that gathers each member's AI output for a big project, the purpose the owner named. It is not in the AI design. It is parked as the next design question, not dropped.
- A self-service takeover of a computer's private-access key that another account holds. The owner had said yes with a condition. It is not built, because the server cannot tell the real computer from someone who only knows the public key.
- A proof that a computer really holds its private-access key. The agent's choice, open to correction, is to make no later design for it.
- Bundling the 3D viewer code into Wabi instead of loading it from outside. It stays for later; no task is named.
- A note inside the app when no call relay is set. The agent's choice, open to correction, is not to add one.
- Refusing to start the server when an operator secret is short or is the example from the docs. Not built; the owner chose to start normally and warn loudly (T2 a).
- Real erasure of a deleted room's stored messages. Asked of the owner as H2; answered with yes on 30 December 2026 and built the day after.
- The relay and the server refuse the known placeholder secret from .env.example. Offered as a small follow-up under H4. The file says: not planned yet.
- Walkthrough steps for the file-link settings, AI placement, the owner's wake switches and the two AI-space settings. They have no step yet; a follow-up plan is to add them. Not written, no tasks.
- Deleting rooms when breakouts close. Dropped, because it would have given moderators a new way to delete rooms.
- Switches that open other owner powers to admins, like the one for guest access. Not planned: "no other power gets a switch like this for now".
- An extra "hold" button so the owner could resume bots without running the waiting requests. Not taken: resuming runs the queue.
- A walkthrough tab of its own for the Reference Desk. Not taken: only a pointer.

## 8. What only you can check

None of these is recorded as done, neither for the part that is live nor for the newer part. They need real devices or a real set-up, never the live server while it serves people.

- A call between two devices on two different networks, including one where both sides need the relay, and one on phones using mobile data.
- Every new or changed screen in a real browser: the admins switch, the password prompt when making an admin, the login and first-run screens with guests off, Admin > Storage, the forum and report screens.
- The admin password reset screen and the terminal client's admin reset and sign-out against a real server.
- Dragging channels that have breakouts, and deleting a folder with "keep channels" that holds a voice room with breakouts.
- Phone notifications on a real phone after a ban, a staff password reset and sign-everyone-out.
- The emergency commands on the server machine: the status command on the door's own port, and a refusal through the public address.
- A restore on real Docker and on rootless Podman, and a restore in the desktop app, then signing in again.
- The call relay with a real coturn: that it starts with the new refusals, refuses a private address, and still carries a call.
- The set-up scripts on a test machine: `launch.sh` with and without the relay, and the Windows script on a real Windows PC with Windows PowerShell 5.1.
- The desktop app's private access and tunnel on each desktop system.
- LiveKit removal on a real LiveKit set-up: that a banned, kicked or signed-out person really disappears from the call, and how fast.
- Human spaces with a real AI connection, and their screens on a phone.
- After the branch is put on a server: that pins, quotes, attachments and GIFs stay on their messages after a restart. The first start builds the read model again; `docs/deployment/BACKUP_AND_RECOVERY.md` says how to try it on a copy first.
- The admins switch's Spanish and Thai text, by a native speaker.

The working record names about 90 separate hands-on checks, one or more for each build part. The full list is at the end of [`2026-12-12-authorization-build-decisions.md`](2026-12-12-authorization-build-decisions.md).

## 9. How to continue

Everything needed is in the repository. The session that did this work kept its working files in a scratch folder that does not survive; nothing in it is needed.

**State at the pause**

- Latest commit on the branch: see `git log -1`. The working tree was clean and everything was pushed.
- The scheduled check-in that used to restart the work is switched off.
- The script tests (`python3 -m unittest discover -s scripts/tests`) were run once at the pause with PowerShell 7 present: 215 ran, none skipped, all passed. The server's full test suite was **not** run after the four tasks of the stopped part; its last full run was after build part 8c6 (1625 passed, 12 failed, all twelve on the sandbox-only list).
- Build part 8c7 was stopped between tasks. It had built four of its twelve tasks (`b757558`, `4a42491`, `ef54ac3`, `bca85a6`: the Windows set-up script). A fifth task had just started and was discarded; nothing of it is in the tree.

**Since the pause:** GitHub's run on `4573741` passed the whole Rust test suite with those four tasks in it. The four were reviewed and repaired on 22 December.

**Order of work from here**

1. **Build part 8c7 is finished**: the three tasks for private access and the five for the Windows script were built on 22 December.
2. **Finish the paused planning**: the items in [section 6](#6-answered-not-yet-turned-into-tasks). Each gets a plan, a second reader's attack and a revised plan before it joins the build order.
3. **Build the rounds in order**, 8c to 8m, in parts of about ten to fourteen tasks. Each part: build one task at a time with a failing test first, independent review, a second reader per problem, repairs, one full run of the server's tests, then record the part in the build order, the working record and `docs/PROJECT_STATUS.md`.
4. **Before the four AI rounds** (8j to 8m): put the open design questions A1 to A6 to the owner. The owner answered K1 to K4 and raised no objection to the design, which the agent read as the go-ahead; the owner can still say no before any of it is built.
5. **Before the newer part goes live**: one full run of the server's tests on the finished branch, GitHub's checks on it, your real-device checks, and a human security review, which has never been done. An independent review of the whole branch's diff has never been done either.

**How a session does it.** `docs/audits/evidence/2026-12-authz/method/README.md` explains the scripts. In short: one agent at a time may edit source or run cargo; read-only planning can run alongside; a task is built only from a plan a second reader has attacked.

**Things a new session must know**

- Tests for the Windows script need PowerShell 7. Without it they skip, and a skip is not a pass. Say how many ran and how many skipped.
- Twelve server tests fail only in the sandbox. The list is in `.agents/skills/wabi-run-tests/SKILL.md`. Any other failure is real until shown otherwise.
- Held tasks stay held until their reason is gone. An answer the owner has not given is never built.
- Records the database keeps are not changed without the versioned path (`AGENTS.md` rule 5). "All wabi servers are down, there is no migration to do" does not lift that rule.
- A build session deploys, restarts and reconfigures nothing on the owner's live server, and never edits `Caddyfile.tunnel`.

## 10. How long the rest takes

These are estimates of 12 December, from the pace measured until then. Only the number of queued tasks was corrected since.

- **What is left:** 0 queued tasks, plus an estimated 25 to 45 more from the paused planning, plus the final review and report.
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
