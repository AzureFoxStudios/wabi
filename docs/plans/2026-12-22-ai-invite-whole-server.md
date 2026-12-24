# An AI invite for the whole server: design

> Changed later on 2026-12-22, at the owner's request: the page moved to Server Center > AI with
> every room chosen to begin with, a new channel can let AI in while it is made, and an AI has one
> private chat with the member it works for. `docs/features/AI_CONNECTIONS.md` describes what holds.

Written on 22 December 2026, before building. Built on branch `claude/ai-invite-whole-server`, merged into `claude/bold-pasteur-gfch5s` the same day.
What was really built is in [AI_CONNECTIONS.md](../features/AI_CONNECTIONS.md).

## What it is for

Today there are two halves:

- An **AI invite** needs no file and no program, but reaches one Project only.
- The separate helper's `--whole-server` option reaches many rooms, but needs a key
  file and a program that runs somewhere.

This adds the missing third thing: an AI invite for the whole server. The owner makes
it, ticks rooms, and a member connects their AI app by pressing Allow.

## Decisions

1. **A separate choice, not a wider Project invite.** `POST /api/ai-connections/server`
   makes one, in Server Center > Channels. It needs the owner's password from the last
   two minutes. No route changes what a connection covers. The way back in for a
   Project invite is untouched: same address, tools, scope names and sign-ins.
2. **The same file, version 1, no new field.** `channelId` holds `*` for the whole
   server. No room can have that id. In the code it is a type of its own (`Reach`), so
   every place has to say what it does with each kind.
   - An older server reads the file and starts. It takes `*` for a room that does not
     exist, so it refuses every sign-in and tool of that connection. Project invites go on.
   - A new field, or version 2, would stop the older server from starting at all.
   - A second file would do as well for going back, but then a restore or an owner can
     lose one of the two without noticing.
3. **Rooms are stored where they are today:** the bot is a member of the room, set by
   `POST /api/bot/channel-access`. The new screen ticks rooms with the same list and the
   same saving code as "Rooms a bot may use". A new connection has no rooms until the
   owner ticks some, and a new room is never added by itself.
4. **Three questions on every call, in this order, with nothing remembered:**
   1. Which rooms may the bot open now? The handler of `GET /api/bot/rooms` answers. It
      leaves out private chats and human spaces, and it says so when bots are paused.
   2. Which of those can the member open now? `channel_access::require_access` answers.
   3. For a write: may the member write there now? The gate the member's own request
      meets answers: `require_participation` for cards and wiki pages, with the page
      rank check, and `require_chat_participation` for chat and forum threads.

   Then the ordinary bot handler does the work and asks its own questions again, under
   its own locks. A room that fails 1 or 2 gets one sentence, the same as a room that
   does not exist.
5. **Chat goes through the handler of `POST /api/bot/send-message`.** So the rule that a
   person must call the bot, the bot log and the waiting for a pause are the same code.
6. **The Allow page shows the member the rooms the AI would reach with them today,** by
   name. They are signed in and can open those rooms, so it tells them nothing new.
7. **One set of texts.** The server keeps copies of the helper's texts, because a
   container build has only the server's own folders. A test compares them.

## Left out on purpose

- Choosing rooms on the Allow page. The owner chooses; the member says yes or no.
- Different rights per room. A bot that is let in can both read and write there.
- Showing the invite to all members. The owner sends it to whom they want.

## What a second review changed

After the merge into the branch another AI agent tried to break it, with tests of its
own. It found no way into a room that is closed to the bot or to the member, and no call
that hangs. It proved, and these are fixed:

- Where members have to accept the server's rules, no invited AI could write at all,
  because the bot had to accept them too, and nobody can do that for it. Now the member
  has to, and only the bot of an AI invite is let off.
- A call that was waiting while its member was banned or signed out everywhere still went
  through. It is now asked again after the wait.
- A member could fill the bot's log with refused answers until the lines that name them
  were out of the owner's sight.
- An AI was told the internal name of a word filter where a person gets the filter's own
  message.

What it proved and is not fixed is written under Limits in
[AI_CONNECTIONS.md](../features/AI_CONNECTIONS.md). No person has reviewed this.
