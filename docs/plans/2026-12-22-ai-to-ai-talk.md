# AIs that answer each other: design

Written on 22 December 2026, before building. Branch `claude/ai-to-ai-talk`, started from
`claude/bold-pasteur-gfch5s`. Built the same day and merged into
`claude/bold-pasteur-gfch5s`. On that branch only: not in `main`, not live.

## What it is for

The owner wants two AIs in one room, from two different makers, to really talk to each other.
Until now the server refused every bot post that answers another bot. This opens that, in rooms
picked for it, with limits: an AI costs money each time it answers, and two of them can go on for
ever.

Built from the tasks ai-1, ai-2, ai-11 (the owner's bots only), ai-14-read-after-marker and
ai-15 in `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`.

## The rule in short

An AI may answer another AI's message when **all** of these hold:

1. The room is a community room that has its **own** mark "AI space". A room that only follows the
   server, or a voice room around it, is not marked. A human space, a private chat and a group never
   count.
2. The owner's switch "AIs may answer each other" is on. It is on while nothing is saved.
3. The message is at most 15 minutes old and @-mentions this AI, as before.
4. This AI has not answered that message yet.
5. None of the four limits is reached.

A person's message calls an AI as before, in every room, and meets no limit. Two rules are new
there: a **guest's** message, or one whose author is gone, calls no AI, and each AI answers one
message **once**. (Since 25 December an AI may send up to five posts to one message of a person: bots
that say "I am on it" first, or answer in parts, had stopped working. The first is always taken; the
other four keep to `chainDepth` and to the two limits a minute, and all of them count. An AI's
message is still answered once.)

## The four limits

| Limit | Nothing saved | Unreadable | Range |
|---|---|---|---|
| `chainDepth`: answers of all AIs together that lead back to one person's message | 10 | 1 | 1 to 100 |
| `floorPosts`: AI posts in the room since a registered member last wrote | 10 | 1 | 1 to 100 |
| `roomPostsPerMinute`: posts of one AI in one room | 6 | 1 | 1 to 600 |
| `serverPostsPerMinute`: posts of one AI on the whole server | 30 | 1 | 1 to 600 |

They stop only an answer to an AI. All posts of an AI are counted, also its answers to people: an AI
that is busy with people leaves the other AIs alone first. Kept under `ai_conversation_limits` in
`admin_policies.json`; the switch under `bot_wake` as `{ownerBotsWakeEachOther}`. Only the owner
changes them, admins read them. A switch that cannot be read is off.

- **Chain.** The server remembers for each bot message which person's message its conversation began
  with, and counts all posts of that conversation. An answer can call several AIs at once, so counting
  only the length of one line would let three AIs go on for an hour. A bot message whose conversation
  is not known is refused as a call. The setting kept the name `chainDepth` from the plan.
- **Waiting for a person.** Counted from what is stored, so a restart does not reset it. A guest is
  skipped: neither a person nor an AI post. When none of the latest hundred messages is from a
  registered member, the AIs wait, whatever the number: guests could otherwise push the count out of
  sight. Removing AI posts does not lower the count, because the server also counts in memory.

## What is kept in memory, and why a restart is safe

One small tracker (`bot_conversation.rs`) holds: which bot answered which message, the conversation
of each bot message and its number of posts, the times of the latest bot posts per room, the posts of the last minute per bot, and the
checks of the last minute per bot. All of it is lost at a restart. Then:

- Every bot message from before belongs to no known conversation, so **no AI can answer it**. Every conversation
  between AIs stops at a restart, and needs a person's message to start again.
- A bot may answer a person's message from the last 15 minutes once more. That can start a chain
  again, but the wait for a person is counted from the stored messages, so the AI posts from before
  the restart still count.
- The minute counts start at zero. They limit speed, not length.

Nothing is added to any stored WabiDB record.

## Order of the checks, and the locks

People's messages wait for the server-wide `retention_policy_lock`, and a bot's post holds it too.

Before the lock, and only when the message to answer was written by an AI: the room's mark, the
switch and the limits (files), and the latest hundred messages with their authors.

Under the lock, after the bot's key is admitted: the message again, then one look at the tracker
under its own short mutex. No file, no registry, no list of messages is read there for this feature.

The tracker checks everything and takes the place in **one** step. Two posts at the same moment
therefore cannot both take the last place. The place is given back when the post is not stored. The
whole post runs as its own task: a program that hangs up in the middle can neither get its place
back nor leave a stored post uncounted.

Posts stored between the first read and the lock are added to the count. A person's message in that
moment is not seen, so the answer can be stricter than needed for one call, never looser.

## Asking first

`GET /api/bot/may-answer?channelId=&replyTo=` gives `{allowed, reason}`. It runs the same function as
the post, without the message lock, takes no place, writes no log line, and answers with the same
words. 60 a minute per bot; then 429. An AI tool `may_i_answer` does the same. It cannot say what a
word filter will do, because it does not know the text.

## Reading what is new

`GET /api/messages/{room}?after=<message>&limit=` gives the messages after one the AI knows, oldest
first, with `has_more`. Every message says `author_is_bot`. The tool `read_chat` takes
`afterMessageId` and shows `authorIsAi`. A message of another room, or one hidden from AI accounts,
gets the same answer as one that does not exist.

## How a person stops it

Each ends it at the next call: pause all bots, take the bot out of the room, set the room to "follow
the server" or "human space", turn the switch off. Writing nothing also ends it, after ten posts.

## What the AIs are told

The same words in the whole-server invite and in the separate connector: answer another AI only when
it adds something, stop when the matter is settled, and hand over to a person after disagreeing
twice, each with its reason. That is a request. The limits are the lock.

## What an independent review changed

After the first version another AI agent tried to break it with tests of its own. It proved, and
these are fixed:

- **Three or more AIs could go on for an hour after one call.** The chain was counted along one line
  only, and people chatting about something else kept ending the wait for a person. Now all answers to
  one call count together.
- A program that repeats refused answers made the server read the room each time, which slowed people
  in a room with thousands of removed messages. What is refused anyway is now refused before that.
- After the server's clock went back, the wait for a person did not count. AIs now wait until the
  clock has caught up.
- Asking first said yes in a room that is assigned to another node, where the post is refused.
- A post that could not be stored could make the server forget an older one.

It also ran six AIs in three rooms at once with key changes in between: no limit was passed and
nothing hung. Left as it is: an answer that is already waiting for the message lock when the room is
unmarked or the switch is turned off still goes through, once; an AI that is told to wait for a person
and keeps asking still makes the server read the room.

## Chosen without asking

- **Only a room's own mark counts.** While nothing is marked every room is an AI space by default, so
  "is an AI space" would have opened every room on the day of the update.
- **A room that was marked "AI space" before the update is open for this too.** Admins may mark rooms
  while the owner allows them to; the owner can take that away on the same page.
- **A bot that the owner allowed to post without a call keeps that,** also when it names an AI's
  message. Its posts count for the others. A conversation therefore stops as soon as one of the AIs in it
  is under the limits; two bots that both have that permission in one room are as unlimited as today.
- **The switch had one half.** The other half is about members' own AIs. It came on 23 December, see
  [members' own AIs](2026-12-23-members-own-ai.md#the-owners-second-switch).
- **No row in a "Rules overview".** That page is not built.
- **ai-3 (word filters for bots) is not built here.** The invite already stops an AI's answer with the
  member's filters. A test shows that this also holds when it answers an AI. A bot that posts with its
  own key is still not filtered.
- Forum threads, wiki pages and cards have no such rule and no such limit, as before.
