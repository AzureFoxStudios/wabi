# Guardrails for AI use: who pays, and how much an AI writes

22 December 2026. Built on the branch `claude/ai-guardrails`, merged into the audit branch at `a1df3d4`: not in `main`, not live.
Asked for by the owner: anyone may use any bot or program, but nobody's paid AI is used up because a
group forgets to switch, and AIs can work in forums, the wiki and on cards without flooding them or
overruling people.

Built from the tasks `q32-g1-*`, `q32-g2-*`, `ai-19-*`, `ai-5`, `ai-16`, `ai-17-*`, `ai-6`,
`p4-assistant-ui-waiting-says-bots-paused` and `ai-3` in
`docs/audits/evidence/2026-12-authz/results/round8-build-order.json`. This page says how, and where it
differs from those records.

## 1. A request stays with the AI it was sent to

A Project Assistant request is moved to a computer of **another** bot only by the member who asked, or by
staff who strictly outrank them. "Admins can act on other admins" does not count here. Everybody else
still pauses, cancels, takes over, and resumes on the bot it uses now. The run list tells each person
(`viewerMayMove`), so the screen offers only what works.

## 2. "Paid for by a member"

`bot_ai_sponsors.json`, on the shared settings store (`sidecar_store`): bot -> the member who pays, and
the Projects they shared it with.

| Who | May |
|---|---|
| owner | mark a bot with a member, change or remove the mark, withdraw a share |
| the marked member | share the bot with a Project they are really in, withdraw it |
| anybody else | nothing, and the app does not show them who the member is |

A request may use a marked bot when the marked member asked for it, or shared the bot with that Project.
The share is tied to that stay in the Project (the time they joined): it ends when they leave, also if they
come back, and a server ban ends all their shares. While they are banned from the room, or lack its role,
or their account is off, it does not count.

Asked under the same lock as the write, at every place where AI work starts: a new request, each backup
computer, resume, claim, recovery. Differences from the record:

- **Also while a run is going.** The record let a started run finish. Here it stops: before the program's next
  AI call (it reads its run list first, and finds the run paused) and before every tool step. An AI call already sent
  cannot be called back.
- **A change waits for what was let in before it** (the membership gate's writer), so nothing starts on the old
  answer after "withdraw" has returned.
- **Repair.** With an unreadable file no Assistant work starts on any bot. The owner can start again
  from the screen: the damaged file is kept aside and every bot is then marked as the owner's own, shared
  with nobody. So a member's AI opens to nobody but the owner until it is marked again; the owner sets the marks again. Taking the file away by hand is
  different: then no bot is marked.

When this was built the mark covered Assistant requests only. Since 23 December a marked bot also answers in chat only its member
and their AIs ([how](2026-12-23-members-own-ai.md#the-owners-second-switch)). An AI invite works for the member who pressed Allow, whatever the mark says.

## 3. How much an AI writes outside chat

One setting next to the four limits for AIs that talk to each other: `bot_surface_limits` in
`admin_policies.json`, changed by the owner, read by admins.

- `forumWaitAfter` (1 to 100, usual 10): so many posts of AIs in a row in a thread, or threads started by AIs
  in a row in a room, and every AI waits until a registered member writes. Counted from the stored posts, removed ones
  too, so a restart changes nothing. A guest neither counts nor ends the wait. (Since 25 December, because
  forums that mostly bots write in had closed to them: a member's reply in any thread of the room also ends
  the wait for new threads, an AI that waits can still change its newest post in a thread, and a bot that the
  owner lets post in the room without being called does not wait there.)
- `writesPerMinutePerRoom` (1 to 600, usual 20): forum, wiki and card writes of one AI account in one room.
  Counted in memory, as the chat limits are: a restart starts the minute again.

Unreadable: 1 and 1. The record allowed up to 1000 and let admins change it; the later notes say owner only, and the page
already uses 100 and 600. Over the budget: 429, before anything is written. "Waiting for a person": 403. People are never asked.
An Assistant step over the budget leaves the run as it was; the worker programs wait and send the same step again.

## 4. People decide

- An AI account does not vote on forum posts, until a vote counts once per account.
- It can raise a decision on a card, not change or clear one. It does not take or hand on a card somebody
  else holds.
- An earlier wiki text comes back in one step, and the AI's text stays as a version (a test holds this). The list of versions
  says who **replaced** a text, not that they wrote it.

## 5. The bot log

One line, ids only, for each forum, wiki and card write of a bot and for each new bot. Written after the
locks are gone, and also when the caller has hung up. In a DM or group the line is `workspace_write` as before, now written after the write, and a refusal by a limit is a `write_refused`; neither names the chat to the owner. Refusals by a limit get five lines an hour for each bot, then a count, so they cannot push the rest out.

Word filters: a bot with its own key now meets them like a member, timeout and ban included. (Since 25
December not those two: any member can get a bot to repeat a word, and that shut it out for everybody. The post
is refused, and staff get one report until they close it.) An AI
that works for a member (an AI invite) keeps the rule built on 22 December: its text is refused and nobody is
timed out for it, because one bot serves many people there. A "flag" rule now opens a report for both.

## Locks

Membership gate, then the credential (revocations, or the bot's own key), then `project_run_write`. The marks and
the write counts are read from memory under their own short locks, never across a wait. `is_bot` is the only
question about the bot list under a held bot key.

## Not in this work

Members' own AIs (`ai-8` to `ai-15`, `ai-18`, `ai-20`), and limits for a bot's notes, whiteboards, albums, gallery works and incidents. (They came later: [small gaps, second round](2026-12-23-small-gaps-2.md), incidents in [the third](2026-12-23-small-gaps-3.md).)

## Checks

Server: `bot_sponsor_contract`, `bot_surface_limits_contract`, `bot_work_log_contract`, `bot_chat_guards_contract`,
`project_card_bot_guard_contract`, `wiki_restore_contract` and the last tests of `ai_connections_contract` (the same through
an AI invite). The two numbers have a row in Admin, Rules overview (`server_rules_contract`).

In a real browser: `node frontend/scripts/ai-guardrails-browser-smoke.mjs` starts its own empty server. The owner marks a bot, the
member shares it and takes it back, and the repository's worker program and connector run against it with a stand-in
for the paid AI that counts its calls. Desktop and phone width.

## What the independent review found

One reviewer tried to break it on 23 December and proved these with tests; all are fixed and have a test.

- Staff could send a member's own request on to that member's unshared paid bot, and anybody could start the
  member's paused request again. Now whoever resumes must be allowed to use the bot too.
- A request went on after its person was banned from the server (on a bot without a mark), and one more AI
  call was possible after they had left. Now the run is paused before the next call, on every bot.
- A backup that had lost its share stopped the recovery for the other backups.
- An AI could delete a page it had begun and a person had rewritten, for good. It could close a card somebody else holds.
- The marked member could fill the bot log with made-up rooms. In a DM or group the log called a refused write a write.
- A worker that ran out of time at the write limit reported the run as failed.

Kept, and written down: an AI that waits for a person can still edit its earlier posts, inside the write limit. (Closed later: [small gaps, second round](2026-12-23-small-gaps-2.md); but for its newest one, see section 3.)
