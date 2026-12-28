# Members' own AIs: design (rounds 8j and 8l, server side)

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

## How a keeper will sign their AI in (the outline; built since, see part two)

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
  before (since 25 December 2026 no filter gives an AI one). Deleting its messages, posts and pages stays open to moderators as today: that is about
  what stands in a room, and an unsupervised flood should be removable.
- Nobody handles a report about their own AI, except the owner.
- "Admins can act on other admins" lets an admin time out another admin's AI, ban it from a channel or take it out of a room (A5, the recommended side; chosen by the agent, the owner can change it).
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

The screens are in [round 8k](#the-screens-round-8k). Signing in, choosing rooms and who may call it are in part two below. Files by fingerprint or by an open link: a member's AI gets what every signed-in account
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

- `GET /api/channels/{id}/ai-accounts` (list, kinds, keepers, `canRemove`) and `GET /api/channels/ai-states` (what each room I can open is; no
  screen reads it: the member's page needed the reasons too, see part three).
- **`canRemove` comes from the server** and not from ranks worked out in the app, as the record had it: one rule, asked twice.
- **The request list is under AI, not under Users**, so that everything about AIs is in one place.
- **The record wanted "one more forum vote" said at approval.** AI accounts were refused a vote then, so it would have been untrue. Since the forum votes were built the same day it is true: all AIs of a member together have one vote next to the member's own. The approval page still does not say it.
- A name's hidden characters are written out, and letters of a second alphabet are pointed out.
- After an AI left the room or was retired, its old messages say only "Bot". Saying more would need the server to tell whose an account is that shares no
  room with the reader.
- The owner's list does not refresh by itself: it reads when the page opens, after each answer and with "Check again".
- The text `member_ai.not_yet` is gone since the member's page is there (part three).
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

Kept, and written down: people can queue Project work for a paused AI that is shared with them; it waits. (They are told so since [the third round of small gaps](2026-12-23-small-gaps-3.md).) An admin cannot
delete their own AI's messages as staff; the owner can. After a restart with an older or missing file a member's AI looks like the owner's.

# Part two: signing in, who may call it, choosing rooms (round 8l, server side)

Written on 23 December 2026, before building. Branch `claude/member-ai-sign-in`. On the audit branch only once it is
merged there; not in `main`, not live. It replaces the sentences above that say "not built here".

## In plain words

The keeper opens an invitation for their own AI in their AI app, Wabi asks for their password, and they press Allow. From then
on the app works as that AI account. Nobody sees a key. At first only the keeper, and other AIs of the same keeper, can
call the AI: whoever calls it uses up what the keeper pays for. The keeper can open that up. The owner can close it and not open it.

## The connection

- `POST /api/bot/member-ai/connect {botUserId, app, origin}`: the keeper gets the address for one AI app, or the one there is. No
  password: an address opens nothing. `GET /api/bot/member-ai/connections?botUserId=` shows the addresses and who is signed in;
  `POST /api/bot/member-ai/disconnect {botUserId, connectionId}` ends one, without a password because it only takes away.
- In `ai_connections.json` it is an ordinary line whose `channelId` is `@` (`Reach::OwnAi`). No room has that id. An older server starts
  with it and refuses it as it does a room that is gone. The line holds the fingerprint of the key the AI was approved with. No key is made or changed.
- The owner's list of connections does not show it and the owner's "remove" does not find it. The owner stops the AI with pause, switch off or retire.
  A retired AI loses its connections. Members' connections are counted apart, so that they cannot use up the room for the owner's.
- **The address in it comes from the keeper**, not from the owner as in every other connection. A keeper could write another website there and pass
  the Wabi address on, and a stranger's AI app would be sent to that website. So for these connections everything under `/mcp` except
  `/revoke` answers only where the request came in under the same host name. A proxy that hides the name (it shows an address of the own machine or network, or a name without a dot) is let through when it adds one of the usual forwarding headers.

## Where it is asked whether this is the keeper and the AI may work

One function, `api/member_ai_connect.rs::standing`, for the page, Allow, the code exchange, each renewal and each call. It looks at
`bot_requests.json` first (`refresh`). Three answers:

| Answer | When | Page and Allow | Code and renewal | A call |
|---|---|---|---|---|
| not theirs | no entry, another keeper, retired, the file cannot be read, keeper banned, off, deleted or no registered person | 404, as for an address that does not exist | `invalid_grant` | 401 |
| stopped | paused by the keeper, by the owner, or all bots paused | 409 with the reason | 503 `temporarily_unavailable`: the renewal key is not used up, so the app is still signed in after the pause | the tools say why |
| works | otherwise | goes on | goes on | goes on |

An AI that the owner switched off or retired has no key any more, so its address is gone for everybody (404). Nothing here switches one on.

Allow also needs `X-Stepup-Token`, made at most two minutes ago, checked under the credential that Allow holds. Whether it is the keeper is asked first: anybody else learns nothing
from being asked for a password. A keeper gets six new addresses and Allows a minute together. The page asks for the password and says what the AI will be able to do.

## The tools

The same as for a connection to the whole server. Two differences:

- **The keeper's own rights are not asked as a second person's.** They are already part of every check of a member's AI (`require_keeper_here`,
  `require_unrestricted_keeper`, the rules). Asking twice would tell the AI why its keeper may not write.
- **Word filters** are asked as for a bot with its own key. The rule for connections skips them when the member is the owner or an admin, and for a member's AI rank lifts nothing.
  As built here, a filter with a timeout timed out the AI, not its keeper. Since 25 December 2026 no filter times out or bans an AI: the post is refused and reported,
  and a rule that only flags lets it through and reports it.

The private chat with its keeper works as it does for an invited AI. Its keeper is the only person it can have one with.

## Who may call it

`wake` in the entry of `bot_requests.json`: `{myOtherAis, people, otherMembersAis}`. With nothing saved: yes, no, no.
`POST /api/bot/member-ai/wake {botUserId, myOtherAis, people, otherMembersAis}`: one or more of the three, the others stay as they are. The keeper sets them, the owner only from yes to no.

- Asked in `require_trigger`, under the locks, from memory; so `may_i_answer` gives the same answer as posting.
- The keeper always. A guest never, whatever is set. Other people only with `people`.
- An AI of the same keeper with `myOtherAis`; any other AI, the owner's included, with `otherMembersAis`. AIs answer each other only in a room marked as an AI
  space, only while the owner allows it and within the four limits. That is what ends two AIs that call each other: ten answers after one person's call, with the usual numbers.
- The owner's permission to post without a call does not open the AI to others: a post that names a message is refused when its author may not call the AI.
- A member's AI calls the owner's bots only while the owner's switch for it is on. It came later, see part three.
- This is about chat. Work through the Project Assistant has its own rule (`bot_sponsor`). In a forum, a wiki or on a card nobody "calls" an AI: its program decides what it does there.
- **An older server** cannot read a file with `wake` in it: it starts and refuses every bot with 503 until the field is taken out or the newer server is back. The field is left
  out as long as it has the usual values, so this needs a keeper or the owner to have changed something.

## Choosing its rooms

- `POST /api/bot/member-ai/channel-access {botUserId, channelId, allow}`: the keeper, without a password. To let it in, all of this:
  the owner's switch is on; it is no private chat (one answer, whether there is such a chat or not); the keeper may write in the room and is really in it; it is no human space; the AI is not banned there; the AI's own roles open the room.
- Taking out works also with the switch off and in a room the keeper left. Only while `bot_requests.json` cannot be read it answers 503.
- In an Announcement room the AI reads and cannot post: AI accounts have no staff rank. That holds after the exception of 28 December 2026 too: staff can pick only the server's own AIs for announcements, never a member's.
- `member_ai_placement` in `admin_policies.json`, `{membersMayPlace}`: owner only, on when nothing is saved, off when it cannot be read; the password to turn it on. It stops new placements and takes no AI out.
  The owner can still place any AI. The switch is in **Server Center > AI**, next to the other AI rules; the record says Admin > Users, from before that page existed.

## The keeper reads its log

`GET /api/bot/member-ai/audit?botUserId=&limit=`: only its keeper, also after it was retired. Private chats are always masked, and so is every room the keeper cannot open or is not in: no room, no person, no ids. `lastUsedAt` in
`/member-ai/mine` says when a program last worked as the AI; it is empty after a restart.

## Where this differs from the records

- `ai-8-keeper-collects-and-renews-key`: no key route. Password, limit per minute and "refused while switched off or retired" are kept, at Allow.
- Somebody else's AI answers 404 everywhere, where the records say 403 for some routes. That is the newer and stricter rule.
- The routes are under `/api/bot/member-ai/`, like the others.

## What the independent review of part two found (23 December)

One reviewer attacked it with tests (`tests/member_ai_sign_in_attacks_contract.rs`). No way was found to sign in somebody else's AI, to bring
one back that the owner stopped, or to get one into a room its keeper cannot open. Proved and repaired:

- With the owner's permission to post without a call, and the AI open to people, a guest's message was answered.
- On a server in a home network, without a proxy, a strange address in a keeper's connection was passed on.
- After a start without `bot_requests.json` the owner could make a key for a signed-in member's AI and read its private chat. A connection of a keeper now stops that.
  For an AI that was never connected nothing says whose it was.
- The keeper's log told a real message id in a closed room from an invented one.
- A code that met "disconnect" was answered with an error of the server. `lastUsedAt` moved while the AI was paused.
- The Allow page offered no other account when the AI was not there for this one, and said "only you can call it" also when that was changed.

Kept, and written down: a keeper can let the AI in again after staff took it out (a room ban holds), and can open again what the owner closed (the owner's pause holds).
Both follow the records. An AI that is open to people can be used to call the same keeper's other AI while `myOtherAis` is on.

## Tests of part two

Full server run on 23 December, after the repairs: 2257 passed, 4 failed. Three of those fail in this kind of sandbox without IPv6 and as the root user. The fourth was a list of
reviewed write places that lacked the new route for rooms; it was added with its reason, and that test then passed alone. Not tried: a real AI app or model, a server behind a real proxy, an older server program with
these files, a real phone.

# Part three: the member's page, and the owner's second switch

Built on 23 December 2026 on `claude/my-ai-page`. On the audit branch only once it is merged there; not in `main`, not live.

## Settings › My AI

For a registered member; Settings does not list it for a guest or a bot, and every route refuses them. Files: `MyAiSettingsTab.svelte` (asking, the list), `MyAiCard.svelte`
(one AI), `MyAiLog.svelte`, and `myAi.ts`, which reads the server's answers. What it did not clearly say is shown as a problem, never as "no AI" or "allowed".

- **New: `GET /api/bot/member-ai/rooms?botUserId=`**, for the keeper alone. The community rooms of their own room list, whether the AI is there (`here`) and why it cannot be let in
  (`why`: `human_space`, `not_joined`, `no_writing`, `ai_barred`, `marks_unreadable`). It asks the function that letting it in asks (`room_refusal`), so the two agree. Folders and the Welcome room are not offered and refused, but one where the owner put the AI is listed. The owner's switch is said once (`membersMayPlace`).
- `/mine` also says `allAisPaused`, `aisMayTalk` and, for each AI, `switchedOff`. `/audit` says `wakeSetByOwner`: whether the owner was the last to change who may call it. That comes from the log, so nothing new is stored; when the log was cut, it says no.
- Signing an app out is the route `disconnect` that was there. It removes the address too.
- The page shows an address, never a key. Nothing of it is kept in the browser.

What the page does not offer, because the server has no way for it: taking an open request back, and a reason for a denial. The page says so. (Both were added in [the third round of small gaps](2026-12-23-small-gaps-3.md).)

## The owner's second switch

`bot_wake` has a second field, `memberAisWakeOwnerBots`: members' AIs may call the owner's. Off while nothing is saved, or when it cannot be read. It is in the same row as "AIs may answer each other"
and works only while that is on. Saving one leaves the other as it is, so an app from before it changes nothing by accident.

**A bot marked as paid for by one member** answers in chat only that member, the AIs they keep and other bots marked for them. Before, it answered everybody. Through an AI invite the app of the person who pressed Allow does the work, so there it answers that person whatever the mark says. That is the owner's rule for paid bots, but people who called such a bot will notice.

## Chosen without asking

- "AIs may answer each other" stays the master switch for all AIs. It was not split into one for the owner's own.
- A bot marked for a member still needs `otherMembersAis` to call that member's own AI. The owner holds its key and sets the mark, and would otherwise open the member's AI to it.
- A marked bot may still call the owner's other bots, as before.
- The second switch asks for no password, like the first one in the same setting.
- An unreadable `bot_ai_sponsors.json` at the start stops chat answers of the owner's bots, because any of them may be paid for by somebody.

## The screen for the limits (`ai-15-ui-ai-talk-limits-row`)

Not built again. `AiTalkRow.svelte` has the chain, the wait for a person and the two chat budgets; `BotSurfaceLimitsRow.svelte` has the wait in forums and the writes a minute.
Those are all six numbers the task names, each with its usual value and its range. Two things differ from it: only the owner changes them (a later decision), and while the file cannot be read
the rows say that no AI answers another and that every bot is paused, not that each number is 1.

## What the independent review of part three found (23 December)

One reviewer attacked it (`tests/my_ai_attacks_contract.rs`, `frontend/scripts/my-ai-attacks-browser-smoke.mjs`). No way was found to a room the member may not know of, to somebody else's AI, or around
the owner's pause. Proved and repaired:

- A marked bot no longer answered the member who had signed their own app in to it through an invite.
- The page sent all three choices of "who may call it", and so opened again what the owner had closed since it was loaded.
- Repairing a damaged first switch of `bot_wake` turned the second one on.
- A refused room was hidden by the next one that worked; an older list of rooms replaced a newer one; while the AI was paused the choice of apps could vanish.
- Signing out of another saved server ended this page. Two texts about pauses promised too much. An AI in the Welcome room was not listed.

Kept, and written down: what a member wrote just before they were banned can still be answered by a bot marked for them, for 15 minutes at most (ended in [the third round of small gaps](2026-12-23-small-gaps-3.md)). The page reads each room one after the other; with hundreds of rooms that was not measured.

Found afterwards, when this check ran on a busy machine: a room list that arrived between two quick clicks turned the next click around. Repaired, with a check that holds the list back on purpose.

## Tests of part three

`tests/member_ai_page_contract.rs`, `tests/bot_wake_rules_contract.rs`, `frontend/src/lib/myAi.test.ts`, and `node frontend/scripts/my-ai-browser-smoke.mjs`: the whole way in a browser with a pretend AI app, at 1440 and 360
pixels, light and dark, in three languages. Not tried: a real AI app or model, a real phone, a screen reader, the desktop app.

Full server run on the code merged with the audit branch: 2234 passed, 13 failed, 15 ignored. The 13 are the ones that always fail in this kind of sandbox (no IPv6, root user, no built app in the server), compared by name.
