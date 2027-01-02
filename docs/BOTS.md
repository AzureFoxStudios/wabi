# Bots

An ordinary bot is a program with a key. The owner makes it in Server Center › AI and bots.

## Five calls

**Make a bot** (owner, password):

```http
POST /api/bot/create
{"username": "dice"}
```

The answer holds `botToken` once. Later calls use `Authorization: Bot <key>`.

**Listen:**

```http
GET /api/bot/inbox?after=<cursor>&wait=25
Authorization: Bot <key>
```

The answer comes at once when there is something, otherwise after `wait` seconds (at most 25) with an empty list. The next question carries the cursor. A cursor holds a mark of this start of the server. After a restart an old cursor gives `"fresh": true` and listening begins now.

**Register commands:**

```http
PUT /api/bot/commands
Authorization: Bot <key>
{"commands": [{"name": "roll", "description": "roll some dice"}]}
```

**Ask whether it may answer:**

```http
GET /api/bot/may-answer?channelId=<id>&replyTo=<message>
Authorization: Bot <key>
```

**Post:**

```http
POST /api/bot/send-message
Authorization: Bot <key>
{"channel_id": "<id>", "content": "4", "replyTo": "<message>"}
```

## What a bot hears

A bot hears messages that @-mention it, answers to its own messages, and its own commands, in channels that are open to it. Nothing else. Never a private chat or a group.

The inbox keeps the last 200 events or 15 minutes, in memory. What nobody has asked for in 15 minutes goes away. Two programs with the same key: the newer question wins. Text, kind and command are taken from the message as it is when it is handed out.

A command is a second way to call the bot. `/roll 2d6` is an ordinary message. If two bots share a command, the menu sends `/roll@dice`.

## Limits

At most 30 commands. A name is `[a-z0-9_-]{1,32}`. Names the app itself uses are refused. The same rules that decide what an AI may read decide what a bot may hear: the channel, hidden messages, a human space, mute, ban, and the pause of all bots.

## An address that posts

The owner makes an address for one channel. Whoever sends something to it posts there.

- `{"text": "…"}`
- Discord's webhook form: `content`, `username`, `embeds` with title, description, url and fields. Discord's libraries send `payload_json` in a form as soon as a file comes along: the text is taken, the file is left out. The answer is 204 without a body, or 200 with `?wait=true`.
- GitHub: the same address with `/github`, for push, pull request, issue and release. GitHub sends a form with `payload=…` unless somebody changes it; JSON is taken too.

The body is at most 64 kB (GitHub 1 MB). Thirty posts a minute. A wrong or dead address is always 404. An empty text is refused. `@everyone`, roles and people in such a text alert nobody. A link that holds an @ stays as it is. Nothing is fetched because of a post.

See `examples/bots/dice.mjs` and `examples/bots/dice.py`.
