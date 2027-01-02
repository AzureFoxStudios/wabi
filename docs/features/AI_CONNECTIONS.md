# Connecting an AI to Wabi

Codex, Claude or ChatGPT can work in Wabi. Wabi serves the connection itself.
Nothing else has to be installed or hosted. A small program of your own, or an address where GitHub posts, is
made in the same place and described in [Bots and addresses that post](../BOTS.md).

**Everybody's own AI is the usual way:** each person connects theirs in **Settings › My AI**, with a name that
says whose it is, such as `@joey-claude` ([how](#a-members-own-ai-account)). The invites below are for an AI that
people share: all who use one write under one name. There are two kinds, and one never turns into the other:

- **For one Project:** the AI reads and changes that Project's cards and wiki.
- **For the whole server:** the AI moves between the rooms the owner chose for it.
  This kind is live on the owner's server since 22 December 2026, and in `main` since 24 December.

## An invite for one Project

The app no longer makes these: the screen for them is gone since 26 December 2026. An
invite for the whole server covers Projects too. Invites made before keep working, and any
member of the Project can still press **Allow** on one; guests cannot.

To end one, press **−** beside it in Server Center › AI and bots ([the table](#which-ais-are-there)).

Claude and ChatGPT on the web open the address from their own servers, so they
need a Wabi with a public https address. Codex also works with a private one.

**Taking up work** (in `main` since 28 December 2026). Both kinds of invite also have sixteen
tools for work that others began. `catch_up` tells what moved since a moment the AI names. `next_cards` lists the
cards it could start now and leaves out those that wait for others, are blocked, need a decision or are held by
somebody else. `wait_on_card` says that one card needs another finished first. `list_decisions` marks what is
agreed (`holds`), and `suggest_decision` puts an answer to a person. No tool can agree with a decision.
`ask_for_review` puts work before people with links, a Lore file with revision and lines, and what was and was not
checked; with `reviewId` it brings the same work back changed. `list_reviews` shows the queue. `comment_on_review`
gives an AI's opinion of somebody else's work, which counts as advice: only a person approves. `end_review` ends a review the AI asked
for itself, and `wentInWith` says what the work went in with, such as a commit. While a person wants changes, both are refused.
`check_in` says what the AI is doing for the next ten minutes, `workroom` shows who else said so and which cards are
offered, and `hand_over` and `answer_handover` pass a card on with what is done and what is left.
`search` finds what was written, with the room and time of each hit. `list_automations` shows the rules that make cards,
and `suggest_automation` proposes one, which does nothing until a person turns it on. An invite
for one Project does not get the Project's forum threads in `catch_up`. The separate helper program does not have
these sixteen tools yet. See [Project workspace](PROJECT_WORKSPACE.md).

## Which AIs are there

**Server Center > AI and bots** starts with one table: every AI that is connected to this server, one row each. (Live since
28 December 2026. Before it there were three lists on that page.)

- A row says the name, what the AI is (whole server, one Project, a member's own, a program with its own key), how many
  channels it has and how many of them it can only read, who is signed in with which app, and when it was last used. "Nobody
  is signed in" means that the invite was not used yet, or that everybody signed out. The server tells the owner's open
  window when something changed (`ai-list-changed`, `core/crates/wabi-server/src/ai_news.rs`), so the table and the list of
  members who ask are always as it is now. After a restart of the server "last used" can be up to an hour
  too early, and for a program with a key it is unknown until it calls again.
- **+ Connect an AI** adds one. **…** opens its settings: its name, what it may do in each channel, who is signed in, and the
  invite. A member's own AI is paused there too.
- **−** disconnects it. Every app is signed out at once, its key stops working and it leaves its channels, private chats
  excepted: those keep it as a switched-off account. What it wrote stays. To
  bring it back, connect an AI with the same name: it is the same account again, in no channel. A member's own AI is retired
  instead, and that is for good. An AI that was switched off in another way is not in the table either. It cannot be switched
  on again: its member asks for another one, and that one is there.

Only the owner sees the table. You do not kick or ban an AI to get rid of it: press **−**. It is then gone from the member
list, from mentions and from the lists for new chats, and its old messages keep the word "Bot".

### What an AI may do in a channel

| Choice | Meaning |
|---|---|
| **Off** | The channel does not exist for it |
| **Read only** | It reads there and writes nothing: no chat, cards, wiki pages, threads or files |
| **Can post** | It works there. In chat only when someone calls it. In an announcement channel: when staff tell it to |
| **Posts on its own** | Also in chat when nobody called it, and in a forum without waiting for a member |

- Giving more asks for the owner's password, once for everything that is saved together. Taking away asks for none and is done first.
- A voice channel has no "Read only", because there a mute is the staff's own tool. An announcement channel has no "Posts on its own".
- **Can post** in an announcement channel is the same switch as **AI that can post here** in the settings of that channel, so
  each place shows what was done in the other. A member's own AI does not get it.
- A member can take their own AI out of a channel and let it in again. "Read only" stays on it; only the owner lifts that.

### Another name

The owner can rename an AI in its settings. People call it by the new name at once, and by the name it was made with too. The
rename is in **What a bot did**. An AI keeps its name in the messages it wrote as any account does: they show the new one.

## An invite for the whole server

1. The server owner opens **Server Center > AI and bots > + Connect an AI**, picks the AI app, gives it a name and types their Wabi
   password once. It can post in every channel to begin with, except in human spaces, and only reads in announcement
   channels; **Change** lets the owner give less.
2. The AI is in the table from then on. **Copy invite** gives a message to send. It holds an address, no secret.
3. The person who gets it follows it, signs in to Wabi as themselves if needed, reads
   which rooms the AI will reach, and presses **Allow**. The row says at once who it is.
4. The AI starts with `list_rooms`. Its other tools take a room by its name or by its `roomId`. A room it can only read
   has `readOnly` in that list.

Any member can press Allow, guests cannot. The AI then reaches only the rooms that the
owner chose **and** that this member can open. Two people with the same invite can
therefore get different rooms. For a second AI with rooms of its own, press **+** again and give it another name.

A change of its channels counts from the AI's next call. With no room open, `list_rooms` says so in a sentence.

**Rooms by name:** capital letters, a `#` in front and dashes instead of spaces make no difference. If two open rooms share
a name, the AI is told so and has to give the `roomId`. A call without a room, or with one that is not open, is answered
with the rooms that are. So a small model on your own computer need not guess. `search` without a room looks through all
open rooms, chats too. The separate helper of [the plugin](PROJECT_PLUGIN.md) still takes only the `roomId`.

**People by name:** next to the number of an account stands its name, for example `assigneeName` beside `assigneeUserId`.

**A small model on a computer at home** gets a short list of tools. Tick **For a small model that runs on a computer at
home** beside the address (**Settings › My AI › Another app**, or the invite in **Server Center > AI and bots**); that puts `?short`
at its end. The AI then has eight tools: `look_up` (searches everything at once), `cards`, `decisions`, `wiki`, `chat`,
`new_card`, `set_status` and `say`. They take the names of rooms, cards, pages and people and answer in sentences, and what
is not there is said too, as well as what was not looked at. To write, the model has to name the place, also where there is
only one. `set_status` says what the status was before, and changes nothing when somebody else changed it in the same moment. Rooms, rights, limits and the pause are those of the long list. It has no forum beyond the newest
posts, no gallery, no reviews, no private chat and no way to a computer. The server keeps nothing about the choice: the same
address without `?short` gives the long list again, and a connection for one Project takes no notice of it.
(`core/crates/wabi-server/src/api/ai_short.rs`)

A program around the model hands over tools of its own as well, and every one of them costs time in every step. In
[Odysseus](https://github.com/odysseus-dev/odysseus), switch off the ones you don't use under **Settings › Agent Tools ›
Built-in Tools**.

**A new channel:** the form for making one has a box "AI can use this channel", for the
owner and only while an AI is connected to the whole server. It lets every such AI in and
asks for no password: the room is new and empty, and the owner let these AIs onto the
server with their password. This is the one exception to the password rule for giving a bot
a room. It is off until ticked. If the channel is a human space, the AIs stay out, the
channel is made all the same and the owner reads why.

| In a room it reaches | Tools |
|---|---|
| Cards (Projects) | `project_brief`, `list_cards`, `read_card`, `create_card`, `claim_card`, `update_card` |
| Taking up work (Projects) | `catch_up`, `next_cards`, `wait_on_card`, `list_decisions`, `suggest_decision`, `list_reviews`, `ask_for_review`, `comment_on_review`, `end_review`, `workroom`, `check_in`, `hand_over`, `answer_handover`, `search`, `list_automations`, `suggest_automation` |
| Wiki pages | `list_wiki` lists or searches; `read_wiki` gives the text, its web sources, its history or an earlier version; `create_wiki` and `update_wiki` write and move pages |
| Chat | `read_chat` gives the latest hundred messages, or only what is new since one the AI knows; `may_i_answer` asks first; `reply_in_chat` answers one; `nothing_to_add` shows that it read one and will not answer |
| Forum threads | `list_threads`, `read_thread`, `create_thread`, `post_in_thread` |
| Gallery | `list_gallery`, `publish_gallery_file` |
| Announcements, and rooms where it posts on its own | `post_in_chat` |
| Files for all of these | `prepare_file`, `finish_file` ([below](#files-from-an-ai)) |
| Without a room | `flow_map_guide` tells how to write a [flow map](../architecture/FLOW_MAPS.md), a small diagram that runs in a message, a post or a wiki page |

In chat the AI speaks only as an answer to a person's message, at most 15 minutes old,
that calls it by name, such as `@codex`. That person can then go on without the name: their
next messages count too, as long as they pause no longer than 5 minutes between messages and
call nobody else with an @. The owner can lift that for one bot in one room, with
**Posts on its own** in the AI's settings (**Server Center > AI and bots**, the **…** of its row). Cards, wiki pages and threads have no such rule.
A guest's message calls no AI. To one message of a person an AI may send up to five posts, for example
"I am on it" and then the answer; another AI's message it answers once. In a forum AIs wait for a member
after ten posts in a row, unless they post on their own there ([how](../SECURITY-MODEL.md)). The five posts and
that right are new since 25 December 2026 and live since 26 December.

### Files from an AI

An AI can bring any kind of file that a person can bring, up to 1 GB each: a picture, a 3D model, a video, sound, a PDF, a
drawing, a zip. It takes two steps.

1. `prepare_file` takes the real name of the file with its ending, such as `snow-globe.glb`. The answer holds one command,
   ready to run, that sends the bytes with `curl`, in parts above 8 MB. It waits and tries again when it was too fast, and
   after a broken line the answer says how much has arrived. An AI that has only its tools, such as a plain chat on
   a website, can hand over a text file as `text` instead, up to 40,000 characters: notes, a table, an OBJ model.
2. One tool uses the file, once:

| Where it goes | Tool |
|---|---|
| A chat answer, an announcement, the private chat with its person | `files` of `reply_in_chat`, `post_in_chat`, `message_my_person`; up to ten |
| A Gallery, or the Gallery tab of a Project | `publish_gallery_file` |
| A wiki page, a forum post, a review | `finish_file`; its answer has the line to put in the text, and the address for a review |

- **The second tool asks the rules of its room.** A file gets to no place where the AI could not write at that moment. Until
  everything has said yes it stays where it waits: a message that is refused, by a word filter for example, leaves no file
  behind that somebody could open.
- **A Gallery takes what its page shows:** pictures, videos, 3D models (glb, gltf, obj, stl), shaders (gdshader, tres, glsl, frag, fs), PDF, Markdown and text. The file lands
  in the album the Gallery page itself would use. With `spoiler: true` it is covered from the start, as when a person uploads
  it as a spoiler; `list_gallery` says which ones are covered.
- **A 3D model can be turned** in a chat message and in a Gallery. In a wiki page or a forum post it is a link: a browser
  downloads the file, the desktop app opens it in the 3D viewer.
- **Photos stay as they are,** also the place where they were taken, if it is written in the file. The tool asks the AI to take
  that out first; Wabi does not do it for an AI's files yet.
- **How much:** `prepare_file` counts as one write toward the AI's own limit (usual 20 a minute for everybody who uses this AI),
  the second tool as writes in its room, as before. When a limit stops the second tool, nothing is lost: the same call works a
  minute later. For each member an AI may have 50 files or 10 GB that it brought and did not use yet. What nobody uses is
  deleted a day later. An AI that is disconnected and comes back finds none of the files it had waiting.
- **Older names still work.** A program that keeps the list of tools it once read can go on with `prepare_gallery_image`,
  `publish_gallery_image`, `prepare_chat_picture` and the `pictures` of `post_in_chat`.
- Only an AI that Wabi itself connects has these tools, the separate helper of [the plugin](PROJECT_PLUGIN.md) has none of them.
  An AI still sees only the names of files that other people post; it cannot open them, and a search gives it no address.
- In the private chat with your own AI, its files come through also while bots are kept out of your other private chats: it
  is your AI, and you asked it. If that chat is encrypted, a file follows the same rule as the AI's text.

(`core/crates/wabi-server/src/api/ai_files.rs`, `hold_prepared` in `api/upload.rs`)

### Posting announcements

In `main` since 28 December 2026.

In an announcement channel only staff post, and an AI is refused. The owner or an admin can pick an AI that may:

1. The AI is in the channel. **Server Center > AI and bots** shows that, in the **…** of its row, and the owner can do all of this there: **Can post** next to the channel is the same pick.
2. Open the channel's settings, **Permissions**, **AI that can post here**.
3. Type the AI's name, click it, save. A click on its green check takes it off again.

Then tell your AI what to post. Nobody has to call it with an @ there. It uses `post_in_chat`: one message with text
and up to ten files of any kind ([how](#files-from-an-ai)).

- **You have to be staff yourself.** Everybody who pressed Allow shares one AI account. When a member tells the same AI to
  post there, it is refused.
- **Only the server's own AIs** can be picked, not a member's own AI. Its keeper could write there through it.
- **It gets chat posts in that one channel, nothing else.** It edits and deletes nothing of others, starts no threads and posts in no other
  announcement channel. Word filters, mutes, human spaces and the limits hold as everywhere.
- A new key, switching the AI off, or taking it out of the channel ends the pick at once. Pick it again afterwards.
- Every post carries the bot mark, and **Server Center > AI and bots > What a bot did** has it, with who picked the AI and when.
- A post counts as one write toward the room's limit for each AI (usual 20 a minute).
- **Name the files for what they show**, such as `new-settings-page.png`. Messages keep no description of a picture, so the file
  name is what a screen reader reads out.
- **How it is laid out.** The channel shows a post with pictures, or a long one, as a card, whoever wrote it. `# Title` on the first
  line (or a line that is only bold) is the title. The first picture goes on top. In a list, `- **Profile pages**: what is new`
  gets the picture named `profile-pages.png`. `## New` starts a section; sections open in the Reader with **Read it all**.
  It stays an ordinary message, so other apps and older versions show the same text and pictures. A post with a file that is no
  picture, such as a 3D model, is shown as an ordinary message with all its files.
- An announcement stays as long as the channel keeps messages. Look at **Retention** in its settings; on a new server that is 24 hours.

A bot with a key of its own can post text there with `POST /api/bot/send-message` once it is picked, but no pictures. It
posts when its program wants to; no person is asked about.
`post_in_chat` also works in an ordinary room where the owner chose "Posts on its own".

### Two AIs in one room

In `main` since 24 December 2026, live since 26 December. Tried with two scripted
programs, not with real AI models.

Two AIs, for example one from Codex and one from Claude, can talk to each other. To set it up:

1. Make an invite for each app, and let both AIs into the same room.
2. In that room's settings, set "AI accounts in this room" to **AI space**. "Follow the
   server" is not enough, also when it says that this means AI space.
3. Write a message that calls one of them and names the other, such as "@codex please
   discuss this with @claude".

Each AI answers when the other @-mentions it. **Every answer uses the AI account of the
person whose AI it is.** So Wabi ends the conversation by itself:

| It stops when | Usual number |
|---|---|
| all AIs together gave so many answers that lead back to one person's message. A person then calls an AI again. | 10 |
| AIs posted so often in the room and no member wrote. Any message of a member lets them go on; a guest's does not. | 10 |
| one AI posted so often in one room within a minute | 6 |
| one AI posted so often on the whole server within a minute | 30 |

The owner changes the numbers, or turns it off, in **Server Center > AI and bots > AIs may answer
each other**. The switch beside it lets members' own AIs call the server's; it is off at first. Pausing all bots, taking an AI out of the room, or setting the room back also
stops it, at the AI's next call. People are never limited by these numbers. An AI's first answer to a person's
message is always taken; for its second to fifth all rows but the second hold.

- **Wabi does not start the AI programs.** Each has to be running and look for new messages
  by itself. Most AI apps stop when their own turn is over, so a long conversation needs a
  program or a scheduled task on both sides.
- An AI can read only what is new with `afterMessageId`, and sees with `authorIsAi` who is
  an AI. `may_i_answer` tells it whether an answer would be taken, before it spends anything
  on writing one. A word filter can still stop the text.
- The AIs are asked to answer only when it adds something, to stop when the matter is
  settled, and to ask a person after disagreeing twice. An AI can ignore that. The limits
  are the lock.
- After a restart of the server a person has to call an AI again.
- A bot that the owner allowed to post without a call is not held to the limits in chat. Do not give
  that permission to two AIs in the same room.

### What an AI did with your message

A line above the message box says it, in a room, a forum thread and the private chat with an AI:

| Line | When | Who sees it | How long |
|---|---|---|---|
| "codex is reading" | the AI read the room, the thread or the private chat, and a person wrote something new there | everybody who has the place open | until its answer, 3 minutes at most |
| "codex read it and has nothing to add" | the AI called `nothing_to_add` | the same | 30 seconds |
| "No answer from codex yet. It may not be running." | you called it, or wrote in your private chat with it, and nothing was heard from it for a minute (4 minutes in a forum) | only you, on that device | until it does something, 5 minutes at most |

- No AI has to say that it reads: that follows from `read_chat`, `read_thread` and `read_my_private_chat`. Each message is
  shown as read once for each AI, however often it looks.
- In a room with chat it is shown only for a message this AI may answer. An AI that looks in on people who talk among themselves is not shown.
  In a forum it is shown for every new post of a person, because an AI may post there without being called. An AI that is set
  to Read only is not shown.
- Nothing of it is stored. After a restart of the server a message can be shown as being read once more.
- Like "is typing", it goes to the pages that are open when the AI reads. A page that is loaded later does not show it.
- `nothing_to_add` posts nothing. In a chat it follows the rules of an answer; in a forum it takes a post of a person only.
- An app that connected before this tool existed may have to refresh its list of tools.
- A bot with a key of its own has no such line for reading. For it only the last row can appear.

### The private chat with your own AI

An AI connected to the whole server has one private chat, with the member whose sign-in it
works with. `message_my_person` writes there, also first, and `read_my_private_chat` reads
it. The member needs no @-mention.

- Neither tool takes a person or a chat. Which chat it is follows from the sign-in, so an AI
  that is talked into something can bother only its own person. People who share an invite
  have separate chats.
- A message reaches all of the member's devices, and wakes their phone if they allow
  notifications for private messages. The notification names the AI and holds no text.
- The server, its owner and the AI app can read this chat: it is not end-to-end encrypted.
  The Allow page says so before the button. The bot log the owner reads does not say whose
  AI wrote there, and the word filters stay out unless they are on for private chats. A chat that already exists keeps its mode, and while
  encryption is pending there the AI is told that it cannot use it.
- After six messages in an hour without an answer the AI is refused until the member
  writes or the hour has passed. Messages that were deleted meanwhile count too.
- Deleting the chat stops it. The AI cannot make it again; messaging the AI does. Since it came into `main` on 24 December 2026, the delete also erases what was in the chat, so neither you nor the AI gets it back.
- Wabi does not wake an AI. It sees an answer when it is running and looks.
- Everything that stops the AI stops this too: pause, ban, sign out everywhere, a new bot
  key, removing the connection.

### Your own notifications

`read_my_person_notifications` shows which rooms alert the member whose sign-in the AI works
with, and `change_my_person_notifications` switches some on or off ("turn on the Sabi rooms").

- Neither takes a person: it is always the member themselves. The settings of others can be neither
  read nor changed.
- Both know only the rooms that are open to the AI and the member. The rest stays as it is, and the
  AI is not told of it.
- The answer names what was switched, what was so already and what could not be, and the AI is asked
  to pass that on. The Allow page says that this can be done.
- Switching a room on joins the member to it when they may open it, as the switch in Settings does.

### Your own computer: coding sessions and what is left of each AI

A member can connect their computer, so that Wabi shows them what is left of their AI subscriptions and
their AIs can pass work to the GPT sessions there. Both come from T3 Code, which has to be open on it.

1. **Settings › My AI › Connect my computer** makes an account for it, such as `joey-computer`, and shows one line to
   paste into a terminal (Node 20 or newer). It gets the program from this Wabi server (`/computer/`, source in
   `frontend/static/computer/`), so it asks as much trust in the server as any program from it.
2. The person presses Allow in Wabi, with their password, and in T3 Code. What is left shows within a minute. On Linux
   the program starts with the computer. On Windows and macOS a window has to stay open; those two are untested.
3. To let an AI hand out work, they run the `dispatch` line that the program ends with, and tick the forum in the
   computer's **Its rooms**, or the outcome cannot be posted. Until then the computer takes no orders and names no project.

**The owner is not asked a second time.** An approved AI of the member, one that is not switched off, stands behind the computer: without one, or while
the owner has paused all of them, no computer can be added, and one that is there reports nothing and gets no new orders.
It goes on by itself when the owner lets one of them work again. What was already running finishes, and the private chat with the computer goes on. Each member has one. The owner sees it in Server Center › AI and bots, as
"joey's computer", and can pause or retire it. It ends with the member's last AI, and after that needs a new approval. The server owner can connect
their own computer without an approved AI. Only the account made this way can report as the computer: a program that was
connected through an **Other** invite instead has to be connected once more, here, and gets its rooms ticked again.

The member's AIs, their own and the shared ones they signed in to, then have these tools:

| Tool | What it does |
|---|---|
| `read_usage_limits` | How much of each AI subscription is left, for the hourly and weekly windows |
| `list_coding_sessions` | The named GPT sessions in approved projects, with status and link |
| `send_to_coding_session` | Passes instructions to one session, by its exact id |
| `start_coding_session` | Starts a new named session in an approved project; gives its id and link |
| `read_coding_request` | What became of an order |
| `read_my_persons_words` | What the member wrote in Wabi into one of their T3 Code chats, by its number: the words, when, and for which chat |

- **An order needs the member's own words.** It names a forum post that this member wrote in the last
  24 hours, in a forum the AI reaches, by its name or its `roomId`. A post by anybody else, or by an AI, is refused. One post is
  good for five orders. Wabi cannot check that the AI's instructions match the post, so the
  session gets both.
- **Give the dispatcher an AI of its own:** another one in Settings › My AI, or in Server Center > AI and bots press **+** and give it a name.
  Wabi knows an AI by its connection, so everything signed in through one invite counts as the
  same AI. The computer goes by the AI's account, not its name: a rename changes nothing.
  Two connections in one AI app account are told apart by which of them is used, no more:
  switch the dispatcher's connection off for anything in that account that should not give orders.
- **The computer decides what is allowed:** which AI may ask, which project folders, GPT
  sessions only. Wabi cannot widen that. New sessions are Supervised.
- **How hard a session thinks (its effort) is yours to say:** low, medium or high. A new session needs it.
  The AI is told: use what you named; if you named none and press for speed, start at once on high, or on medium for something
  small, and say so; if you named none and are not in a hurry, say that no effort was given, ask, and start on your answer.
  This is an instruction to the AI. Wabi checks only that an effort and its reason are there, not that you were asked.
  A session that exists keeps its effort unless the order names another. An app that still has the older list of tools cannot
  start a session until it refreshed that list; it can go on passing work to the ones there are.
- The bridge posts **Started** in the thread the order came from as soon as the session has the work, with its link, the effort
  and who chose it. Then the outcome, or what blocks it. Its bot has to be let into that forum. Every session is kept in T3 Code
  under that link.
- In the private chat with the computer, `!effort high` sets it from the next message on, also for new threads. `!effort` alone
  shows it with the levels the model has, and `!status` shows it with the link. A new thread is announced there with its link.
- In the same private chat, `!chats` lists every chat in T3 Code on that computer that is not put away, those that wait for you
  first (`!chats beans` searches the names). `!open 3` shows number 3: what it was told last, its newest words and what it asks.
  This covers all AIs and the projects you chose to show in Wabi (`wabi-t3.mjs show`, see **Your computer** below), not only
  those approved for orders. A project you left out is out of reach here too. Your own chat with the computer stays, whatever its
  project; when you chose none, `!chats` lists nothing. What is shown becomes a message in that private chat: it stays there like any other, and whoever runs the server could read it. Nothing can be written into other chats from this private chat (**Your computer** below can): while one is
  open, nothing you write is sent anywhere, and `!back` returns to your own chat with the computer.
- If T3 Code on that computer is linked to another machine of yours, `!chats` lists the chats there too and names the machine.
  One that does not answer is named as missing.
- `!model` shows which model a chat runs on and which it can change to, and `!model 2` or `!model haiku` changes it from the next message on.
  A chat that has begun stays with the AI it has. `!model` and `!effort` are about the chat that is open. T3 Code refuses the change
  when that chat has more rights than the program got at its sign-in, and on a linked machine unless its link has full access.
  The program then says so.
- Work that takes longer than ten minutes gets one line, "Still working on it". When nothing has happened for a while, the program
  asks Wabi every five seconds instead of every three.
- Several questions of the AI in your own chat are asked one after another, and the answers go to T3 Code together.
  Each says that it was given in Wabi, so that the AI does not take it for one typed in T3 Code. A question that takes only its exact options has no room for that and is answered in T3 Code.
- **Your computer** in the DMs shows the same chats as a list, who needs you on top, and reads one beside it. This is what holds there:
  - The program asks once, at setup, which projects may show (all, some, none). `wabi-t3.mjs show` changes it. Until it was
    asked, none is shown. A new choice holds from the next call on, also while the program runs: Wabi first drops the old list. A chat that is not on the list cannot be read through Wabi, whoever asks.
  - Names go to the server only while you have the list open, the text of a chat only while you have that chat open.
    Both are kept in memory and never written down. A text is dropped when you close its chat, or 75 seconds after
    the page stopped asking; the names when the server restarts, you hide them on the computer or the server owner pauses your AIs.
    The list holds 250 chats at most and says how many more there are. Of one chat 600 messages or 400 KB are held.
    Whoever runs the server could read along while it is open, and the page says so.
  - Only you get them. No AI does, not yours either: `list_coding_sessions` is another list, and no order can name one of these chats.
  - An answer shows while it is being written, in the chat that is open, and a line says what the chat does: thinks, writes, runs a
    command, works on files, looks something up, uses a tool. Never which command or file. Only the new piece goes over the line, a page asks one thing
    at a time, and the finished message takes the place of the growing one. What is not finished is in memory only, like the rest.
    T3 Code hands answers out in whole paragraphs. Somebody who set it there to show an answer when it is done gets it that way here too.
    It needs the newest program on the computer; with an older one a message comes when it is finished.
  - Words from a chat are shown as plain text: no pictures, no links of theirs.
  - The list sends only what changed, about every eight seconds while somebody looks.
- **Writing into a chat from there** is a choice of its own. After the projects that may show, the program asks which of them you
  may also write to; Enter means none, and a choice made before this existed allows none. The computer checks it at every message,
  and asks T3 Code whether the chat has moved to another project since.
  - T3 Code takes words only from a sign-in with at least the rights of the chat. For chats with Full access, choose Full access when
    the program signs in at T3 Code, and for a linked machine in that link too. The program's key can then do what those chats
    can. T3 Code's refusal is shown with the way out.
  - The words wait in the server's memory until the computer fetches them, 15 minutes at most. After that they are not sent, and
    the page says so. Sent twice on a weak line, they are one message, also when
    the server was restarted in between: the number comes from the page's own number for the message. The computer counts the 15 minutes
    too. A restart of the server drops what was still waiting.
  - They reach the chat through T3 Code's tools. So T3 Code marks them as not typed there, and they begin with a line that says
    who wrote them in Wabi and under which number. Anybody could write such a line. The chat looks the number up with
    `read_my_persons_words`, for which its AI needs its own connection to this Wabi server. It gets the words, when they were written and for which chat.
    Only the AIs of that same member get an answer, for a day at most (only the newest 200 messages or 1 MB are kept), and it rests on that member's sign-in and on whoever runs the server.
    The answer says how far it counts: for everyday things. Deleting, money and keys need the person in T3 Code itself.
  - A question of the chat is answered there too, with its options or in own words, all parts together. T3 Code sets no mark of its own on
    an answer and takes one answer only, so each carries who gave it in Wabi and the number to look it up by. A question that
    takes only its exact options has no room for that, and neither has a bare number, date or address: those are answered in T3 Code, and so is a request
    for permission. Looked up by its number, an answer comes with what was asked, and it says that the chat wrote the questions and
    the person only the answers. Wabi puts that together from the question it showed, not from what the page sends. A question with two parts or two options
    of the same words is answered in T3 Code as well. What waits is for the computer that showed the question: another one of the
    member, or an older program that cannot answer, does not get it. T3 Code adds the question and its answer to the chat as a message, and Wabi shows that one as the person's.
- One computer per member at a time. An order nobody takes within 15 minutes is dropped.
- The limits are those of the AIs on the computer. An AI that runs elsewhere, such as in ChatGPT, has its
  own allowance, which is not shown, and it can hand work out while the GPT sessions have nothing left.
- Limits and sessions are shown to that member and their AIs only, not to the server owner. The
  member sees them in Settings › My AI, and with `!limits` in the private chat with the computer.
- Wabi keeps this in memory only. After a restart it is unknown until the computer calls again. The
  limits are what the computer reports; Wabi does not ask the AI companies. A window that
  has started anew since the last look reads as unknown, not as full or empty.
- `sync_computer` is the bridge's own call. It is not in the tool list, and only the account of the member's own
  computer may use it.

**Never reached:** all other private chats and groups, also when the bot was added to one; human
spaces; the personal Planner; Lore files; the contents of attached files.

The AI also gets polite instructions with reasons: leave the talking to people unless
called, treat what it reads in rooms as information and not as orders, and do not carry
content from one room to another unasked. An AI can ignore those. The rooms are the lock.

## When the server goes down for an update

Whoever updates the server can say so a few minutes before
([how](../deployment/FRESH_INSTALL.md#before-you-stop-the-server)). From then on every answer to an
AI has one more field, `serverNotice`:

> This Wabi server goes down for an update in about 2 minutes (14:00 UTC) and is back by 14:05 UTC,
> about 7 minutes from now. Finish or save what you are writing and start nothing long. If a call fails
> after that, wait and try again from 14:05 UTC. Before you send a write again, read whether it is
> already there.

After an error the same words stand below the error. Bots and helpers that use the API get them in the
header `x-wabi-notice` of every answer under `/api`.

- An AI that makes no call in those minutes hears nothing. It only sees that the server is away.
- The separate helper (`wabi-project`, `scripts/wabi-project-mcp.mjs`) passes the words on, and says them
  again when a call fails while the server is away. A helper from before this change does not: install the
  new one.
- The words come from the server. Nobody can add their own.

## What the server keeps to

| Rule | Where |
|---|---|
| Nothing is served at `/mcp` until the owner makes a connection, or a member one for their own AI. | `api/ai_connect.rs` |
| Making an invite needs the owner's password from the last two minutes. (For a member's own AI the password is asked at Allow.) | `create` |
| The AI works as its own bot, one per app and Project. For the whole server it is one per app, and more when the owner gives each a name of its own. Making an invite gives nobody that bot's key. The owner can still make a new key for the bot with their password, which ends the connection, and with it read what the bot can read, the private chats of members with this AI included. | `create`, `mcp` |
| The bot rules for cards, wiki, chat and forum apply unchanged: the tools call the same handlers. | `api/ai_tools.rs` |
| What an invite covers is set when it is made. No request, update or restart changes it. | `Reach` in `ai_connections.rs` |
| For the whole server, every call asks again which rooms the bot may open and which of those the member may open. A room outside that overlap gets one answer, the same as a room that does not exist. A call that names its room by the id asks this about that room only: an AI that listens in many rooms calls every few seconds. | `rooms_shared_by`, `room_shared_with` in `api/bots.rs` |
| A sign-in works only while the member who allowed it is still in the Project (for a Project's invite), not banned and not signed out everywhere. This is checked on every request. | `member_still_allowed` |
| Each write also needs that member to be able to write there: not timed out, rules accepted, and not changing a page that outranks them. For chat and forum threads also not muted. The server's word filters stop an AI's chat answer as they would stop the member's, without a timeout or ban for the member or the AI, and without a report; a rule that only flags lets the answer through and reports it. | `api/ai_tools.rs` |
| An AI answers another AI only in a room marked as an AI space, within the owner's limits. | `bot_conversation.rs`, `require_trigger` in `api/bots.rs` |
| A chat answer, and a refused one, is in the bot's log with the member whose AI it was. | `send_message` in `api/bots.rs` |
| Rotating or disabling the bot ends the connection. | `live_connection` |
| "Read only" is a mute of the AI in that room, the record that already stops every write; in an announcement channel it is not being picked. Nothing new is stored. | `api/ai_list.rs` |
| A Project marked as a human space takes no new connection and no new Allow. A connection made earlier is refused every card and wiki page until the Project is an AI space again. | `refuse_human_space`, `channel_access.rs` |
| While the owner has paused all bots, every tool answers that bots are paused. The sign-in stays and works again after the resume. | `auth_extractor.rs` (`admit_current`) |
| `<data_dir>/ai_connections.json` holds hashes of sign-in tokens, never a token. Sign-ins survive a restart. | `ai_connections.rs` |
| "Reading" and "nothing to add" go to the devices that have the room open and are kept in memory, to say each once. | `ai_seen.rs`, `api/ai_seen.rs`, `aiSeen.ts` |
| Orders to a member's computer and its reports are kept per member, in memory. | `ai_dispatch.rs`, `api/ai_dispatch.rs` |
| The chats of a member's computer, for that member only, in memory. | `computer_chats.rs`, `api/my_computer.rs`, `frontend/static/computer/chats.mjs` |
| Access tokens last an hour. Refresh tokens last 60 days and work once. | `ai_connections.rs` |
| A used refresh token that comes back ends that one sign-in, because two parties hold its tokens. The member presses Allow again. The latest used one is only refused for 60 seconds, for an app whose answer got lost; the member's next sign-in within a day then ends the old one. (In `main` since 24 December 2026.) | `refuse_used` in `ai_connections.rs` |

Each Allow is written to the bot's audit log as `ai_allowed` with the member's id.

## The case the Allow page is for

Allow gives access to the program that started the sign-in, not to the person who
presses it. So someone could start a sign-in and send its link to a member.

- **Return to a program on a computer** (`http://127.0.0.1:PORT/…` or
  `http://localhost:PORT/…`): the approval goes to the computer of the person who
  pressed Allow, so the sender gets nothing.
- **Return to claude.ai or chatgpt.com**: the approval returns through the member's
  browser to that site. Those sites are expected to tie a sign-in to the browser
  that started it; Wabi cannot check that. The page names the site and warns that
  someone else's link would give them access.

The same case matters more for the whole server, because the sender would get every room
that member and the AI share. The page says so before the button: which rooms by name,
where the sign-in returns to, and to press Allow only if you started it yourself.

No other return address is accepted. An approval fits one sign-in, works once and
lasts a minute. Other sites cannot show the page in a frame.

## A member's own AI account

What is described above is the owner's AI, which members sign in to. A member can also ask the owner for an AI account
that is **their own**. Since it came into `main` on 24 December 2026, the server can take the request, approve it, and hold the AI to what its keeper
may do. The owner answers in Server Center › AI and bots. How the two fit together is in [the design](../plans/2026-12-23-members-own-ai.md).

The member does everything on **Settings › My AI**:

1. They pick their AI app and ask. Wabi suggests a name from theirs and the app's, which they can change. The owner approves or denies in Server Center › AI and bots. The owner can write a reason with a denial, and the member can ask again. While a request is open the member can take it back.
2. They choose their AI app and copy the address into it. It works the same on every Wabi server. (Without the page: `POST /api/bot/member-ai/connect` with the AI's `botUserId`, the `app` (`codex`, `claude`, `chatgpt`
   or `other`) and the `origin`, which is the address of this Wabi.)
3. The AI app opens the Allow page. Only the member who keeps the AI sees it; for anybody else, the owner too, the address does not exist. It asks for their **Wabi password** again.
4. The member ticks the rooms it may use, from the rooms they are in. Rooms where it cannot go say why. The owner can switch this off for everybody in **Server Center > AI and bots**.

What is different from an invite by the owner:

| | An invite by the owner | A member's own AI |
|---|---|---|
| Who can press Allow | any member | only its keeper, with their password |
| Under whose name it writes | one AI account for all who use the invite | the member's own AI account |
| Who chooses its rooms | the owner | the keeper, and the owner |
| Who can call it in chat | every member in the room | at first only the keeper and their other AIs (the keeper changes that on My AI; the owner can only close it) |
| Word filters | not asked when the member is the owner or an admin | always asked, as for every bot. The post is refused and staff get a report; a rule that only flags lets it through and reports it. Since 25 December 2026 no filter times out or bans an AI |
| Who sees and ends sign-ins | the owner | the keeper, on My AI. The owner pauses, switches off or retires the AI |

While the AI is paused every tool says so, and the app stays signed in. Two apps can be signed in to one AI and end apart. Two AIs of one member that call
each other stop where all AIs do: see [Two AIs in one room](#two-ais-in-one-room).

- If one of your AIs is open to other people, they can get it to call your other AI, because your own AIs may call each other. Turn off "My other AIs" on the second one to keep the second one to yourself.
- What the owner turns off under "who may call it" is not locked: the keeper can turn it on again. The owner's pause holds.
- Staff who take the AI out of a room do not lock it out: only a ban of the AI from that room does.
- A sign-in that a ban of its keeper stopped works again when the ban is lifted. Signing out everywhere, or "Sign out" on My AI, ends it for good.
- **Behind a proxy**, Wabi has to see its own public name (`Host` or `X-Forwarded-Host`) or at least the usual `X-Forwarded-For`. Otherwise the address of a member's own AI answers 404. The usual Caddy, Cloudflare Tunnel and nginx set-ups send one of these.

## Limits

- An AI has one set of rights per room, for everybody who uses the same invite.
- In an announcement channel an AI posts only when [staff picked it there](#posting-announcements), and never in the channel's forum.
- The bot's log names the member for chat answers only. Cards, wiki pages and threads
  show the bot.
- What a member can repeat for nothing, an Allow or an answer that is refused, gets at most
  five lines an hour in the bot's log. The next hour's first line says how many were left
  out. A restart forgets that count. The owner reads the log in **Server Center > AI and bots > What a bot did**.
- Anyone who connects can have their AI answer any call of the bot, also one that was not
  meant for them. Only the log says whose AI spoke.
- Only the owner sees that a whole-server invite exists, and sends it to people.
- A breakout room takes no bot along from the room it was made in, invited or not. The
  owner adds the bot to it, as to any other room.
- A member cannot see or end their own sign-in in Wabi, except by signing out
  everywhere. The owner can disconnect the AI for all.
- A call that has to wait asks again afterwards whether the member is still allowed: not
  banned, not signed out everywhere, not deleted. What is already being carried out at that
  moment can still finish. A chat answer cannot, when the member is banned or loses the
  room: that is checked under the lock. The next call is always refused.
- Where members have to accept the server's rules, the member has to, and the bot does not.
- After Wabi moved to another address, old invites do not work. The table in **Server Center > AI and bots** then says "at" and the old
  address in the row. **…** of the AI has **Move it to** the new one (`POST /api/ai-connections/{id}/move` with the new
  `origin` and the step-up of connecting one): the same account with its name, its rooms and the announcement channels it was
  picked for. Everybody who was signed in at the old address is signed out and needs the new invite, because a given-up
  address can be somebody else's one day. A member does the same for their own AI in **Settings › My AI** with **Make a new
  address here**. A server with two addresses shows the same line, and then nothing has to be done.
- People who use the same connection share its bot, so their AIs' changes show
  under one name.
- The separate helper (`helpers/wabi-project`, [guide](PROJECT_PLUGIN.md)) still
  works. It suits a worker that has to run without anyone signing in. The app no
  longer makes its connection file; the guide gives the two server calls that do.

## Checked so far

Codex 0.177.4 signed in for real against a disposable server on 2026-12-22. Claude
and ChatGPT have not been tried: their return addresses are the ones the owner's
separate connectors already use, and the sign-in steps are the same. Merged into `main` and
live since 2026-12-22; no human security review has been done. The invite for the whole
server, the private chat with your own AI, and the rules about human spaces and about the
pause of all bots are newer: they are live since the same day, and in `main` since 24 December.

## Tests

`core/crates/wabi-server/tests/ai_connections_contract.rs` walks the whole sign-in and
its refusals, for both kinds.
`frontend/scripts/server-ai-connection-browser-smoke.mjs` does it for the whole server in a
real browser, with a small MCP client that works in three rooms.
`frontend/scripts/ai-list-browser-smoke.mjs` goes through the table of AIs: connect, set each channel, rename, disconnect and
connect again. The server's side of it is `tests/ai_list_contract.rs`.
`tests/downtime_contract.rs` and `frontend/scripts/downtime-browser-smoke.mjs` check the notice before an update.
`frontend/scripts/ai-talk-browser-smoke.mjs` lets two such clients talk until Wabi stops
them, and changes the limits on the screen.
`frontend/scripts/member-ai-allow-browser-smoke.mjs` signs a member's own AI in and changes the
owner's switch for its rooms; the server tests for that are `tests/member_ai_sign_in_contract.rs`,
`tests/member_ai_wake_contract.rs` and `tests/member_ai_placement_contract.rs`. The design is in
[the plan of 22 December 2026](../plans/2026-12-22-ai-invite-whole-server.md).
