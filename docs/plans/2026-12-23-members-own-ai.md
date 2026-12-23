# Members' own AIs: design (round 8j, server side)

Written on 23 December 2026, before building. Branch `claude/members-own-ai`. Not in `main`, not live.
The screens of round 8k were added later on `claude/member-ai-screens` and merged into the audit branch, see [the screens](#the-screens-round-8k). Built from the tasks `ai-7-*`, `ai-8-keeper-bot-operation`,
`ai-8-keeper-pauses-ai`, `ai-9-*` and `ai-20-*` in
`docs/audits/evidence/2026-12-authz/results/round8-build-order.json`.

## In plain words

A member can ask for an AI account of their own. The owner says yes once, with their password. The member is
then its **keeper**. The AI can go where its keeper can go and no further. If the keeper is banned, the AI stops.
Staff can act on the AI only when they stand above its keeper. Guests cannot ask.

## Whose AI is an account? One answer

Four things already say something about an AI account. They answer different questions:

| Thing | Question it answers |
|---|---|
| `bots.json` | Is this account an AI, and is its key good? |
| **`bot_requests.json`** (new) | **Whose AI is it?** An approved request names the keeper. No entry: it is the owner's |
| `bot_ai_sponsors.json` | Who pays for Assistant work with one of the *owner's* AIs, and which Projects share an AI |
| `ai_connections.json` | How an AI app signs in to an AI account, and which person pressed Allow |

There is one function for the question "whose", `member_ai::MemberAis::of`. The others follow it:

- **Paying mark.** For a member's AI the payer is not stored a second time. It *is* the keeper. A line in
  `bot_ai_sponsors.json` that says somebody else is ignored; only the Projects the keeper shared it with are
  read from there. The owner cannot set, move or clear the mark of a member's AI. A mark on one of the owner's
  AIs stays what it was: it says who pays, and does not make the AI that member's.
- **AI connections.** A connection made by the owner has its own AI account, which is the owner's. Many members can
  sign in to it; each sign-in reaches what that member reaches. None of that changes. A member's private chat
  with such an AI does not change either.
- **The owner's own AIs** (also `hermes-bot` and those of connections) count as kept by whoever is the owner
  now. Only for staff action does that matter (below).

## How a keeper will sign their AI in (round 8l, not built here)

Nobody handles a key file. Approval makes the account and throws its first key away, as AI connections do. Until
round 8l an approved AI therefore exists but no program can use it. The later step:

1. The keeper presses "Connect my AI". The server makes a connection in `ai_connections.json` for **that AI
   account**. The connection says that it is for a member's AI in the existing `channelId` field with a second fixed word
   (`*` is already "the whole server"), so an older server takes it for a room that is gone and refuses it.
2. The AI app opens the same Allow page. `check` (used by the page and by Allow), the code exchange, the
   renewal and every call ask `member_ais.of(bot)`: the person must be the keeper. Anybody else gets the
   answer for a connection that does not exist. If the entry is missing (a lost file), nobody can sign in.
3. The tools then act as the AI account and pass `admit_current` and `require_access`, where everything built here is
   asked. The rooms are those of the AI account that the keeper can open too.

Three things that step must keep: an AI the **owner** switched off is not switched on by pressing Allow; the
word filters are asked as for a bot with its own key, because the rule for connections skips them when the
member is the owner; and who may *call* a member's AI (answer A2: at first only the keeper) has to be there before
the first AI can sign in, or others could use up what the keeper pays for.

## The rules, and where each is asked

| Rule | Where |
|---|---|
| Only a registered member asks; one open request at a time | `POST /api/bot/member-ai/request` |
| Only the owner approves, password at most two minutes old, once | `POST /api/bot/member-ai/approve` |
| Keeper banned, off, deleted or no longer a registered person; paused; retired | `member_ai::require_working`, in `bot_auth_user` and again in `admit_current`, so also after a wait |
| Not in a room the keeper is not in or cannot open | `channel_access::require_access`, for the AI account |
| No writing where the keeper is timed out, muted or has not accepted the rules | `require_unrestricted`, `require_participation` |
| Not shown the names of rooms it cannot open | `shown_in_room_list`, `room_hidden_from`, the channel and welcome routes |
| Only the keeper opens a DM with it or adds it to a group | `on_create_dm`, `require_group_user` |
| Staff need a higher rank than the keeper | `AppState::outranks` for a member's AI, `member_ai::staff_refusal` |

Everything other AIs obey is asked about the **AI account itself**, before and apart from the keeper: human spaces,
the pause for all bots, the limits, Announcement rooms, word filters, the work log. The keeper's rank can only
take away. An owner's AI still has rank 0.

"Really a member": an admin can open every community room without being in it. Their AI cannot use that.

## Staff and rank

- A member's AI ranks as its keeper in every existing rank question: reports, timeouts, bans, roles, and also
  deleting its posts and pages. It is new, so nothing that worked before changes.
- An AI of the owner: only the owner times it out, bans or mutes it, lifts that, changes its roles, badges or words, or
  handles a report about it (answer A6, the recommended one). Staff may still end a timeout that a word filter gave it, as
  before. Deleting its messages, posts and pages stays open to moderators as today: that is about
  what stands in a room, and an unsupervised flood should be removable.
- Nobody handles a report about their own AI, except the owner.
- "Admins can act on other admins" does not reach AIs until the owner answers A5.
- The owner is never asked for the keeper and never refused.
- `POST /api/server-center/ai-accounts/{id}/remove-from-room`: staff above the keeper take a member's AI out of a
  community room they can open themselves.

## Pause and retire

- The keeper pauses without a password (it only takes away) and resumes with one.
- **The owner can pause any member's AI too.** The record gave the pause to the keeper alone; the rule for this work says
  the owner can pause any AI. The two pauses are kept apart, so a keeper cannot lift the owner's.
- Retire: owner only, for good. The key is switched off, the AI leaves every community room, the entry says retired. Nothing
  written is deleted. DMs and groups keep it in their list as a switched-off account.
- The owner's "new key" route refuses every member's AI, not only retired ones as in the record. A new key would let the
  owner write as the member's AI. `POST /api/bot/disable` works as for any bot.

## The file

`bot_requests.json` on the shared settings store (`sidecar_store`): written whole, renamed, mode 0600, carried by backups.
Unknown fields, a double id or an approved line without an account make it unreadable.

- **Missing:** no requests and no members' AIs. This is every server today.
- **Cannot be read when the server starts:** the server starts. No request, approval or pause by a keeper works (503, in words); a pause by the owner is kept in memory until the repair. Every
  bot is refused with 503, because the server cannot tell whose any of them is. The owner can still switch off
  any bot, retire (the AI is switched off and leaves its rooms; the retired mark follows after the repair), and act as staff.
- **Damaged, taken away or put back without a known AI while the server runs:** members' AIs are refused; the owner's go on. The other settings files on
  this store go on with what they knew. Here the record is stricter, so the file's size and time are looked at each time a bot
  signs in, before any lock. A repaired file is noticed the same way, without a restart.
- **An older server** ignores the file. A member's AI is then an ordinary bot for it, whose key nobody has.
- **A backup from before the approval** brings back a server without the AI account. If only this file is older or lost while
  `bots.json` has the AI, it shows as the owner's bot; nobody has its key.

## Locks

`GRANTS` (names) → membership gate → revocations → owner → `MemberAis::deciding` → bot registry. The store's own locks are
short and never held across a wait. Everything asked under a held bot credential reads memory (`is_bot`, the
entry, the ban list, the account row). A keeper operation holds the revocations and never the owner lock.
Pause and retire take the writer of the membership gate: what was let in before has finished when they answer.

## Not in this work

The screens (8k, below), signing in and choosing rooms (8l), who wakes an AI (8m). Until 8l only the owner puts a member's AI into a
room, with the existing route. Files by fingerprint or by an open link: a member's AI gets what every signed-in account
gets who knows them, its keeper included.

## The screens (round 8k)

Built on 23 December on `claude/member-ai-screens`. Everything about AIs stays in Server Center › AI.

| Where | What | Who |
|---|---|---|
| Server Center › AI, "Members' own AIs" | Requests with approve (password) and deny; the AIs with pause, resume (password), rooms, retire | The owner. Admins see nothing, the server refuses them |
| An AI's message | "Bot · hana's AI", "Bot · server AI" | Everybody in the room. A guest and an AI: "a member's AI" |
| "AI space" / "Human space" at the top of a room | The AI accounts in the room and whose they are | The same |
| Under the message field, on a phone | The words "AI space" or "Human space", because the top bar has no room for them | The same |
| The menu of an AI's message | "Remove this AI from the room…", with a reason | Staff for whom the server says `canRemove` |

- `GET /api/channels/{id}/ai-accounts` (list, kinds, keepers, `canRemove`) and `GET /api/channels/ai-states` (what each room I can open is; for the
  page of round 8l, no screen reads it yet).
- **`canRemove` comes from the server** and not from ranks worked out in the app, as the record had it: one rule, asked twice.
- **The request list is under AI, not under Users**, so that everything about AIs is in one place.
- **The record wanted "one more forum vote" said at approval.** AI accounts are refused a vote now, so it would be untrue. It is not said.
- A name's hidden characters are written out, and letters of a second alphabet are pointed out.
- After an AI left the room or was retired, its old messages say only "Bot". Saying more would need the server to tell whose an account is that shares no
  room with the reader.
- The owner's list does not refresh by itself: it reads when the page opens, after each answer and with "Check again".
- When a member's page to ask and signing in are built, the text `member_ai.not_yet` has to go.
- The setting for rooms without their own mark (`ai-23-ui-owner-ai-space-server-row`) was there already; `aiSpaceChoiceSource.test.ts` holds it.

**Independent review (23 December).** One reviewer attacked the screens and the routes. No way was found to learn a keeper, a payer or a room that should stay
unknown, and no lock that hangs. Proved and repaired:

- An AI that was taken out was reported as "not removed" when a second file could not be saved, and the reason was not logged.
- Long names ran out of the questions, with the end of the name hidden (the shared dialog title now breaks).
- An AI switched off with `/bot/disable` read "Not paused". The owner's list now has `switchedOff`.
- With an unreadable file the owner's list vanished with its pause and retire, which the server still allows. The last known AIs stay. After opening the page
  only then, there is no list to act on.
- One failed answer left messages at "Bot"; it is asked again after 30 seconds, five times at most. An AI that came in while the list was loading was missed.
- An ended sign-in was called a wrong password. "Check again" lost the keyboard focus.

Kept: leaving the removal question with Escape does not always give the focus back to the message (as with "Report message").

Checks: `tests/room_ai_accounts_contract.rs`, `frontend/scripts/member-ai-browser-smoke.mjs`.

## Where this differs from the records

- One shared settings store and no second reader of the file; the two pauses are `pausedByKeeper` and `pausedByOwner`.
- The owner can pause, and gets a key for no member's AI (above).
- One answer for a keeper who is muted, timed out or has not accepted the rules, and one for a keeper who cannot open the room. The
  records named the reason; that is the keeper's business, and an AI repeats what it reads.
- A group whose owner leaves goes to a person, not to an AI. This holds for every bot. Before, a bot could inherit it and nobody could manage the group.
- Only a group's owner adds people, so a keeper brings their AI into groups they own, not into other people's.

## What the independent review found (23 December)

One reviewer attacked it with tests (`tests/member_ai_attacks_contract.rs`). No way was found to read or write in a room the
keeper cannot open. Proved and repaired:

- Admins could still mute an AI of the owner, lift the owner's mute, give it roles and badges and change its words. Only the
  report and ban routes had asked whose it is.
- With a request file newer than the database, an approval wrote a file the server could not read, and a new bot of the
  owner counted as a member's.
- An older copy put in place while the server runs freed a known AI.
- Repaired permissions were not noticed. The owner's pause was lost while the file was damaged.
- Staff saw who had reported their own AI.
- Lore repositories made by a member's AI did not count its keeper's rank. Test: `tests/lore_member_ai_contract.rs`, with the Lore add-on.

Kept, and written down: people can queue Project work for a paused AI that is shared with them; it waits. An admin cannot
delete their own AI's messages as staff; the owner can. After a restart with an older or missing file a member's AI looks like the owner's.
