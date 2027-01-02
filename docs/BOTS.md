# Bots and addresses that post

A **bot** is a program of your own with a key. It hears what is meant for it, and answers. An **address that posts** is for things that only tell you something: GitHub, a build, a thermometer. Both are made by the server owner in **Server Center › AI and bots › Add**, and have a row there with everything else: name, picture, channels, log, a new key or address, and the − that ends them.

Apps like Claude or ChatGPT come in another way: [AI connections](features/AI_CONNECTIONS.md).

## A bot in two minutes

1. **Add › Make a bot.** Give it a name, and the channels it may use. Your password is asked once. Human spaces, staff channels, voice rooms inside a staff voice room, channels for people with a role and Live ones are not in the list: a bot cannot work there. If you gave a bot the role, which only the owner can, add such a channel in its settings (…). A Project whose chat is Live is in the list, because its cards, wiki and files are kept.
2. The page shows the key, this once, and a small dice program with your server's address and the key in it. Save it, start it with `node dice.mjs` or `python3 dice.py`, and the page says "It's here."
3. Write `/roll 2d6` or `@dice 2d6` in one of its channels.

The program is [`examples/bots/dice.mjs`](../examples/bots/dice.mjs), the same in Python is [`dice.py`](../examples/bots/dice.py). Neither needs a package. Change the part that rolls, and it is yours. It can run on any computer that reaches the server; nothing has to be opened in a router.

## The five calls

Every call carries the key: `Authorization: Bot <key>`. Answers are JSON, a refusal has an `error` in plain English. `SERVER` is your Wabi's address.

**1. Who am I, and where?**

```bash
curl -H "Authorization: Bot $KEY" "$SERVER/api/bot/rooms"
```

`bot.username` is its name now, `rooms` are its channels with what it may do there.

**2. My commands.** They show up in the list that opens when somebody types `/`, in the channels this bot is in. Sending the list again replaces it.

```bash
curl -X PUT -H "Authorization: Bot $KEY" -H "Content-Type: application/json" \
  -d '{"commands": [{"name": "roll", "description": "roll some dice, like 2d6"}]}' "$SERVER/api/bot/commands"
```

**3. What is there for me?** The server answers as soon as there is something, or after `wait` seconds (25 at most) with an empty list. Then ask again, with the `cursor` from the last answer: that also says that the events before it have arrived.

```bash
curl -H "Authorization: Bot $KEY" "$SERVER/api/bot/inbox?wait=25&after=$CURSOR"
```

```json
{
  "events": [{
    "kind": "command", "command": "roll", "rest": "2d6",
    "channelId": "12", "messageId": "3-41", "text": "/roll 2d6",
    "author": { "id": 1, "name": "mira" }
  }],
  "cursor": "k3x9:41",
  "fresh": false
}
```

`kind` is `mention`, `reply` or `command`; only a command has `command` and `rest`. Without `after`, or with a cursor from before the server's last start, `fresh` is true and the bot begins to hear from now on.

A poll arrives as the text it is made of, and beside it as `poll`: the question, the answers with their votes counted, and when it ends. To see later how it goes, read the channel: in `GET /api/messages/<channelId>`, the last hundred messages, a poll has the same `poll`.

```json
"poll": {
  "question": "Where do we eat?",
  "answers": [{ "answer": "Pizza", "votes": 3 }, { "answer": "Noodles", "votes": 1 }],
  "severalAnswers": false, "ends": "2027-01-08T18:00:00.000Z", "ended": false
}
```

A bot cannot vote. It can ask, with a text like this one, and the same rules hold: no votes after the end.

````text
```poll
Where do we eat?
- Pizza
- Noodles
one answer
ends: 2027-01-08T18:00Z
```
````

**4. Answer.** `replyTo` is the message that called the bot.

```bash
curl -X POST -H "Authorization: Bot $KEY" -H "Content-Type: application/json" \
  -d '{"channel_id": "12", "replyTo": "3-41", "content": "3 + 5 = 8"}' "$SERVER/api/bot/send-message"
```

**5. May I still answer?** For a bot that thinks for a while. Nothing is sent or counted.

```bash
curl -H "Authorization: Bot $KEY" "$SERVER/api/bot/may-answer?channelId=12&replyTo=3-41"
```

## What a bot hears

- It is told about messages that `@`-mention it, replies to it, and its commands, in the chat of the channels it is in. Posts and comments in a forum call no bot.
- It is not told about other messages, private chats and groups, channels marked as a human space, or anything from before such a mark was taken away.
- **Whoever has the key can do more than listen:** read the channels the bot is in, and write where members may. Give it only the channels it needs, and the key to nobody you would not let in there.
- No guest, and no address that posts, can call a bot. Another bot can, only in a channel marked as an AI space and within the limits for AIs that answer each other.

Where people have to accept the server's rules before they post, a bot of the owner's and an address post without it: a program can agree to nothing.

Every event is looked at once more when it is handed out. A message that was deleted or hidden meanwhile does not arrive, an edited one arrives as it is now, and a channel that was closed to the bot is closed at once.

A command is an ordinary message that everybody in the channel sees. Where two bots have the same command, the list shows both and sends `/roll@dice`.

## Limits

| | |
|---|---|
| Waiting events | The last 200, for 15 minutes, in memory. After that, or when the server starts again, they are gone. Nothing is kept for a bot that has not asked for 15 minutes |
| Programs | One per key. When a second one asks, the first gets `409 Another program is listening with this key` |
| Commands | 30 per bot. Names of 1 to 32 characters from `a-z 0-9 _ -`, descriptions up to 100. Names the app uses itself, like `/map`, are refused |
| Answers | To a message that calls it, for 15 minutes, five to the same message at most. A reply without an `@` can be answered when the same person called the bot in the five minutes before; otherwise the bot hears it and may not answer |
| Posting without a call | Only in channels where the owner set "Posts on its own" |
| Text | 20,000 characters |

"Pause all bots" in Server Center stops everything here at once, an open question too. A paused bot gets a refusal and can go on asking until the pause is over.

A bot that was removed can be made again under the same name, and its old messages are its own again. It starts without channels, commands and roles. If people still have a private chat with that name, it is not given out again: take another one.

## An address that posts

**Add › An address that posts:** a name, a picture, one channel. What is sent to the address appears in that channel. The address holds a secret, and the server shows it once and keeps only a hash of it. Whoever has it can post there, and do nothing else. "New address" makes the old one dead at once. The channel can be any one with a chat that a bot can work in, so no staff channel and no human space, and no Project whose chat is Live.

Wabi keeps the secret out of its own log. A proxy in front of Wabi that writes down every address it is asked for, as nginx and Caddy can, has it in there: whoever reads that log could post.

```bash
curl -d '{"text": "The cake is ready"}' "$ADDRESS"
```

Three forms, told apart by themselves:

- **Text:** `{"text": "…"}`.
- **What Discord's webhooks take:** `content`, and `embeds` with title, description, address and fields. Whatever can post to a Discord webhook can post here with the address changed. When a program sends files along, the text is taken and the files are left out. `username` and `avatar_url` are ignored: the post has the name and the picture you gave it. The answer is `204`, or `200` with `?wait=true`.
- **GitHub:** the same address with `/github` at the end. In a repository under Settings › Webhooks › Add webhook, put it into "Payload URL". Both content types work. Pushes, tags, releases, and opened, closed, reopened and merged pull requests and issues become a line with a link. For everything else GitHub gets its "ok", and nobody has to read it.

| The answer | Means |
|---|---|
| `200`, `204` | It is in the channel, or GitHub sent something nobody has to read (`"posted": false`) |
| `400` | There is no text in it, it is too long for a message, or it is no JSON |
| `403` | The channel does not take it: a human space, a word filter, or the channel's own rules. The log in Server Center says which |
| `404` | Wrong or dead address. Always the same words |
| `413` | More than 64 kB, or 1 MB from GitHub |
| `429` | More than 30 in a minute. `Retry-After` says how long to wait |
| `503` | Bots are paused, or the server has trouble. Try later |

An `@name`, `@everyone` or `/command` in such a post calls nobody and alerts nobody. A text that is a poll becomes one, and people can vote. Links in it are plain links: no preview and no picture is loaded until somebody opens one, also when the address is long gone.

## Under the hood

Keys and addresses are kept as hashes, in `bots.json` and `bot_addresses.json` in the server's data folder; commands are in `bot_commands.json`. None of it is in the database, and an older server ignores the two new files. Keys and secrets are in no log. `GET /api/bot/channel-commands` is what the app asks for the `/` list.

Bots made with the API before there was this page go on as they are and have a row in the table too.
