# Shared Project workspace

The Project view groups a shared Board, Calendar, Wiki, Forum, Gallery and Discussion for a Planning channel. Discussion is the channel's ordinary message stream and composer, reached from the same top-level Project navigation; the broken bottom Project/Chat toggle has been removed. Existing Lore channels also open the Project view and retain their optional versioned Files tab. The separate **My Planner** remains private to the current device/account; opening a Project never uploads its tasks, calendar, or diary. It shows a person's own project cards beside them, see [Calendar](#calendar).

**One kind called Project.** People make one kind of channel, Project. "Keep files in it, with version history" is a checkbox under it, on from the start when the server has the Lore add-on and greyed out with the reason when it does not. On the wire a project with files is still `lore` and one without is `planning`; both open the same page. There is no way yet to add files to a project that was made without them, or to take them away: the choice is made when the channel is made.

**Maturity:** implemented and exercised locally and on a disposable Iyoku Authority, including bounded external-agent tool calls. In `main` and part of the version that is live since 22 December 2026; not accepted as a production release. See [PROJECT_STATUS](../PROJECT_STATUS.md) for the release boundary and the [acceptance plan](../plans/2026-09-27-ai-workspace-first-slice.md) for outstanding tests.

## Shared cards

Cards are durable WabiDB records keyed by channel and card ID. The Authority owns them. The Project Plan uses the same API for people and bot credentials, and edits are there again after a restart. A card records its creator, latest editor, revision, status, priority, due date, assignee, and archive state, plus notes, a checklist, linked cards and a human estimate. In-progress cards identify their assignee as working on the task. **Claim this task** assigns an unassigned unfinished card to the signed-in human (or authenticated bot through the API) and moves it In progress; a competing claim conflicts. Assignment is recorded responsibility, not live cursor/presence detection. Archiving preserves the record and history event; it does not delete it. The current interface refreshes periodically and after saves. A stale edit returns HTTP 409 and leaves the editor's draft open.

For an authorized Planning or Lore channel `CHANNEL_ID`:

| Operation | Endpoint | Body |
| --- | --- | --- |
| List cards, including archived records | `GET /api/projects/CHANNEL_ID/tasks` | none |
| Only the cards that changed since the newest change you have | `GET /api/projects/CHANNEL_ID/tasks?changedSince=UPDATED_AT_MICROS` | none; answers `{ onlyChanged: true, tasks, revisions }`, where `revisions` is the sum of the revisions of all cards. If yours do not add up to it, read the whole list |
| List cards, the finished ones without their long texts | `GET /api/projects/CHANNEL_ID/tasks?texts=open` | none; a card that is done, scrapped or archived comes without `description`, `notes` and `checklist`, and says so: `short: { start, steps, ticked }` is the first line of its description and how far its checklist was. Read the card itself for the rest |
| List current project members for the assignee picker | `GET /api/projects/CHANNEL_ID/members` | none |
| Claim an unassigned unfinished card | `POST /api/projects/CHANNEL_ID/tasks/TASK_ID/claim` | `expectedRevision`; actor comes from authentication |
| Human revision history / estimate burndown | `GET /api/projects/CHANNEL_ID/history` | none; forbidden for bots |
| Read one card | `GET /api/projects/CHANNEL_ID/tasks/TASK_ID` | none |
| Create card | `POST /api/projects/CHANNEL_ID/tasks` | `operationId` UUID, `title`, `description`, `status`, `priority`, optional `dueDateMillis`, `assigneeUserId`, `notes`, `checklist`, `relatedTaskIds`; humans may set `humanEstimateMinutes` (null clears it) |
| Replace/edit/archive card | `PUT /api/projects/CHANNEL_ID/tasks/TASK_ID` | `expectedRevision`, `title`, `status`, `priority`, `dueDateMillis` and `assigneeUserId`, and of the rest what changes: a field that is left out (`description`, `notes`, `checklist`, …) stays as it was; status `archived` archives |

Statuses: `ideas`, `todo`, `in_progress`, `done`, `scrapped`, `archived`. Priorities: `low`, `medium`, `high`, `urgent`. A repeated create with the same `operationId` and unchanged original fields returns the existing card; a conflicting reuse returns 409. An edit requires the card's current revision. Assignments must name a current channel member. These endpoints use the normal channel access and server-rule checks, including for bots; IDs alone grant no access.

Human estimates are omitted from every bot card response and refused on bot writes, including explicit null. Bot edits and claims preserve the estimate. Missing notes/checklists/linked cards preserve them on update. Each checklist entry has a stable ID, title and completion flag. Separate cards are used when a step needs its own assignee, status or review; links must name cards in the same Project. The human burndown uses recorded revisions, shows remaining and total estimated scope, and identifies unestimated work instead of inventing effort.

The optional [Project Assistant](PROJECT_ASSISTANT.md) adds a bounded card/wiki worker. Its page in the app is gone since December 2026. Its acceptance and current limits are separate from the initial one-shot bridge trials below.

## Calendar

**Maturity:** in `main` since 29 December 2026. Tried in Chromium on Linux with a disposable server (`frontend/scripts/project-calendar-browser-smoke.mjs` and `project-board-toolbar-browser-smoke.mjs`), at computer and phone size. Not tried: a real phone, Safari, the desktop app, a project with real data. The Spanish and Thai words have had no native reader.

The **Calendar** tab stands beside Board. It shows the Project's cards on the day they are due, by **Month** or **Week**, or as a **List** that ends with the cards without a date and can be copied as text. The list was the separate Schedule tab before. There is no second copy of a date: the calendar, the board and My Planner all show the card's own `dueDateMillis`.

- A press on a card opens it over the calendar. **+** on a day makes a card due that day. Dragging a card to another day changes its date and nothing else, with Undo; the save carries the card's revision, so a card somebody else changed first is refused (409) and shown anew.
- Finished cards stay, struck through; archived and set-aside ones do not show. "2 overdue" and "5 without a date" beside the month open the list.
- Below a 720px stage the month is small, with up to three marks a day, and the picked day's cards are listed under it.
- A card has a due day, not a time of day. The view last used is kept on the device.

**In My Planner** the open cards that have a date and the person's own name on them show in the Calendar, its Overdue and Upcoming lists and the Tasks panel, from every Project of this server that the person can open, each with its Project's name. Opening or ticking one off there changes the card in the Project, for everybody. They are drawn, never stored: the Planner's own data, its export and its Board do not hold them, and no Planner entry goes to a Project. "Show my project cards" in Planner options switches them off on that device. The personal workspace (`/personal`) belongs to no server and shows none. My Planner reads each Project once when it opens and again when the server announces a change; it never joins anybody to a Project.

## What waits for what, what was agreed, what waits for a look, who is at work, and Catch up

**Maturity:** in `main` since 28 December 2026.

### Cards that wait for others

A card can name cards of the same Project that have to be finished first (`waitsOnTaskIds`, at most 100). This is not the same as `relatedTaskIds`, which only points at something worth reading. The server refuses a card that waits for itself, for a card of another Project, or in a circle; it checks that while it holds the card write lock.

- A card counts as finished for this purpose when it is Done, set aside or archived. A card that no longer exists holds nobody up.
- Every card the server sends also has `stillWaitingOn` (those that are still open) and `waitedForBy` (the open cards that wait for it). They are worked out on each read, not stored.
- A person may start a waiting card early. An AI account may not, by claiming it or by moving it to In progress, and is told which cards are still open. It may add a card to wait for, not take one off.
- A save that leaves `waitsOnTaskIds` out keeps it. A server from before this field drops it from a card that it saves again; the card's earlier versions keep it.

### Decisions

| Operation | Endpoint | Body |
| --- | --- | --- |
| List decisions, latest change first | `GET /api/projects/CHANNEL_ID/decisions` | none |
| Suggest one, or write down an agreed one | `POST /api/projects/CHANNEL_ID/decisions` | `operationId` UUID, `question`, `answer`, optional `reason`, `source`, `taskId`, `replacesDecisionId`, `approve`, `answersCard` |
| Agree with a suggestion or decline it | `POST /api/projects/CHANNEL_ID/decisions/DECISION_ID/review` | `expectedRevision`, `approve`, optional `note` |

A decision is `suggested`, `approved`, `declined` or `replaced`. Only `approved` holds. Any member who may write in the Project can suggest one, an AI account too. Agreeing and declining need a signed-in person: the server refuses an AI account and a guest. That proves which account pressed the button, not who sat at the keyboard, and it does not ask for a rank: every member who may write in the Project can agree.

An agreed decision is never edited. A newer one names it in `replacesDecisionId`, and when a person agrees with that one the older becomes `replaced`. Both stay in the list. When a decision names a card and repeats the card's open question word for word, agreeing also takes the question off the card. The decision, the one it replaces and the card are saved in one event, so a crash cannot leave half of it. `answersCard` refuses the save (409) if the question on the card has changed in the meantime.

### Reviews

Work that should be looked at before it counts as finished: a change, artwork, a build, a document or something else, so it serves a drawing or an order list as well as code.

| Operation | Endpoint | Body |
| --- | --- | --- |
| List reviews, latest change first | `GET /api/projects/CHANNEL_ID/reviews` | none |
| Ask for one | `POST /api/projects/CHANNEL_ID/reviews` | `operationId` UUID, `title`, `kind`, optional `summary`, `items`, `checks`, `taskId` |
| Bring it back changed (a new round) | `PUT /api/projects/CHANNEL_ID/reviews/REVIEW_ID` | `expectedRevision` and the same fields |
| Approve, ask for changes, comment | `POST /api/projects/CHANNEL_ID/reviews/REVIEW_ID/verdicts` | `expectedRevision`, `verdict` (`approve`, `request_changes`, `comment`), `note` |
| Take it back, or say what the work went in with | `POST /api/projects/CHANNEL_ID/reviews/REVIEW_ID/withdraw` | `expectedRevision`, optional `wentInWith` such as `commit 1a2b3c4` |

- A review is `open`, `approved`, `changes_requested` or `withdrawn`. Only a signed-in person's verdict approves it or asks for changes. A `withdrawn` one with `wentInWith` was taken over; the page shows "Went in with …", which is not an approval. While a person wants changes, an AI can neither take its work back nor say that it went in: it brings a new round first. After that it can, also before anybody has looked at the new round. An AI's verdict is stored and shown as advice, and an AI cannot judge work it brought itself. A guest can comment.
- A person can approve work they brought themselves. The page shows both names, so it is not hidden, and a small team is not stuck.
- **Approving does nothing else.** It does not merge, publish, finish a card or move a Lore line. It also does not lock the thing behind a link: what a web address shows can change after the approval.
- A new round sets the state back to `open`. What was said before stays readable with its round and no longer counts.
- An item is a web address, a file uploaded to this room, or a place in the Project's Lore: `path`, `revision`, `startLine`, `endLine`. The revision is stored and shown so that it is clear what was looked at. The link opens the file as it is now, not at that revision.
- A picture from before and one from after are laid over each other when both are files of this server. A picture elsewhere is only a link, so opening the page calls no other site.
- `checks` are what whoever asked says they did: `passed`, `failed` or `not_run`. Wabi runs none of them and the page says whose word it is.
- A file that a review points at counts as used only through the room it was uploaded to, as any file there.

### Workroom

| Operation | Endpoint | Body |
| --- | --- | --- |
| Look | `GET /api/projects/CHANNEL_ID/workroom` | none |
| Say what you are doing | `POST /api/projects/CHANNEL_ID/workroom/me` | `state` (`working`, `needs_person`, `waiting`, `free`), optional `taskId`, `note`, `freeFor` |
| Say that you stopped | `DELETE /api/projects/CHANNEL_ID/workroom/me` | none |
| Offer a card | `POST /api/projects/CHANNEL_ID/handovers` | `operationId` UUID, `taskId`, `left`, optional `done`, `toUserId` |
| Take it, say no, take it back | `POST /api/projects/CHANNEL_ID/handovers/HANDOVER_ID/answer` | `expectedRevision`, `answer` (`accept`, `decline`, `take_back`), optional `note` |

- Nobody is watched. `people` holds only what a person or an AI said about themselves. A message, a claimed card or an open page never puts anyone there.
- What an AI says holds for ten minutes, what a person says for two hours. After that `fresh` is false and the page says that they may have stopped. After a day the row is gone. It is kept in memory only, so after a restart nobody has said anything yet.
- `silent` lists cards in progress whose holder has said nothing lately about them. That means unknown, not stopped.
- An offered card stays with its holder until somebody accepts. Accepting and the new holder are one event. An AI can offer only a card it holds, and cannot accept one that still waits for other cards. An offer by an AI ends when the card gets another holder or is finished.
- `computers` are the Project workers from the optional worker addon with their last report. `yourComputer` is the reader's own computer with its coding sessions; the server sends it to that member alone, never to an AI or another member.
- Check-ins are not in the bot log. Handovers are.

### Search

`GET /api/projects/CHANNEL_ID/search?q=WORDS` finds cards, decisions, reviews, wiki pages, forum posts, chat messages and file names. Optional: `kind`, `sinceMicros`, `untilMicros`, and `everywhere=true` for every room that a person is a member of.

- Every word has to occur; upper and lower case are the same. It looks for letters, not for meaning. Titles come first, then the newest. At most 100 rows come back, with the total.
- **Rights.** Each room passes the same access check as opening it, before it is read and again before the answer is sent. Staff search only rooms they joined. An AI account searches one room at a time, and does not find what was written there while the room was a human space. A connection made for one Project finds no forum posts, chat or files, because it was not given those.
- **Never searched:** private chats and groups, conversations with encryption, and any message whose text is encrypted.
- **Spoilers** are found but shown without their text.
- Nothing is indexed or stored, and the words are not written down. Each search reads the rooms anew, at most 40,000 messages from the newest back; `olderMessagesNotRead` says when that was not all. Two searches run at once on a server, others wait. A large community will want an index later.
- It does not read inside files, Lore files, or old wiki revisions.

### Automations

| Operation | Endpoint | Body |
| --- | --- | --- |
| List them with their last runs | `GET /api/projects/CHANNEL_ID/automations` | none |
| Suggest or make one | `POST /api/projects/CHANNEL_ID/automations` | `operationId` UUID, `name`, `trigger`, `card`, optional `turnOn` |
| Turn on or off, change, remove | `PUT /api/projects/CHANNEL_ID/automations/RULE_ID` | `expectedRevision`, `state` (`on`, `off`, `deleted`), optional `name`, `trigger` and `card` together |
| Fill in its form | `POST /api/projects/CHANNEL_ID/automations/RULE_ID/form` | `operationId` UUID, `expectedRevision`, `answers` in the order of the questions |

- An automation does one thing: when its trigger happens, it makes one card in the same Project. It runs no program, calls no address, sends no message and changes no other card. To give work to an AI, let the card go to that AI; it then stands in its `next_cards`.
- `trigger.kind` is `schedule` (`weekdays` from 0 for Monday, `minuteOfDay`, `utcOffsetMinutes`), `form` (`questions`), `card_finished` (optional `titleHas`), `card_ready`, `card_due` (`daysBefore`), `review_approved`, `review_changes_requested` or `decision_agreed`. `{title}` in the card's title stands for what set it off.
- **Rights.** Only a signed-in person turns one on, changes or removes it. An AI account can suggest one, which does nothing. It acts for the person who turned it on. When that person can no longer write in the Project, it turns itself off and says so. Anybody who can write here can fill in a form; the card is then theirs.
- **Exactly once.** The card and the note that this cause was handled are one event, so a crash or a second look makes no second card. What happened before it was turned on does not count.
- **Bounded.** At most 20 cards a day for each automation, 100 for a form, and 50 automations in a Project. Finishing a card that an automation made does not set off `card_finished`.
- The server looks every 30 seconds. After downtime it catches up on the last day and no further.
- The clock time is kept with the UTC offset of whoever saved it. Where clocks change in summer, save it again after the change.

### Catch up

`GET /api/projects/CHANNEL_ID/briefing?sinceMicros=N` gives what waits for a person, which cards can start, what is stuck and on what, which work waits for a look, which cards are in progress, and what changed after that moment: cards, decisions, reviews, wiki pages and forum threads. Without `sinceMicros` it is the past day. The answer has `asOfMicros` to pass the next time.

- It is put together from this one Project's stored records when somebody asks. No AI writes it, nothing of it is stored, and it holds nothing from another room. It passes the same access check as the board.
- An AI account does not get decisions, reviews, handovers, wiki pages or threads that were made while the Project was a human space, here or in their own lists.
- A card is listed once, with what is different between its version before that moment and now. Edits that undo each other are not listed.
- "In progress" is what a card says. It does not show that somebody is working on it now.
- Cards that can start come in one order, here and under "Next step" on the board's overview: `[JAM MUST]` in the title, your own, priority, how many open cards wait for them, due date, age. The AI tool `next_cards` puts started cards before the rest and does not read the tag. None of them offers a card that somebody else holds. The lists of blocked cards and of cards in progress begin with your own.
- It does not cover the Discussion or the Gallery.
- Human estimates are not in it, and that one changed is not mentioned.
- The page keeps on this device, for each account and Project, when you last looked. The server is not told.

## Open pages update by themselves

An open Board, Calendar, Wiki, Forum or Gallery shows what somebody else wrote without a reload, in a Project's tabs and in a room of its own.

- **The announcement.** After a change is saved, the server sends the Socket.IO event `room-content-changed` with `{ "channelId", "kind" }`; `kind` is `forum`, `wiki`, `gallery` or `tasks`. It never carries a title, text, author or post ID. The page then reads again through the ordinary, access-checked API.
- **Who gets it.** Only connected accounts that could open the room at that moment: the check is `channel_access::require_access`, the same one those reads pass. Somebody who is not in the room, is banned from it, lacks its role or is signed out gets nothing. A guest gets it only for a room the guest has joined.
- **Where it comes from.** One place, `WdbAdapter::note_room_change` (`adapter/room_changes.rs`), called after the commit, so writes by people, bots, AI connections and the Project worker are all covered. A new event type for one of these pages must be added to its list. The sending runs on its own task (`socketio/room_changes.rs`): it cannot delay or fail a write.
- **What the page does.** `frontend/src/lib/roomChanges.ts` gathers changes that come close together into one quiet reload. While a wiki page or a card is being edited, or the person's own change is being saved, the reload waits until that is done, so an outdated save is still refused with 409.
- **When an event is missed.** The page also looks once a minute, when its window is shown again and when the connection comes back. That is also how it works with an older server that does not send the event.
- **What goes over the line.** The whole list of a project's cards comes once, the finished ones without their long texts (`?texts=open`): in a big project nearly all the text is in those, and a board shows one line of it. The text of such a card comes when somebody opens it, copies it or picks it in the Table, and that of all of them when somebody types into the Table's filter field. A page that has no more than the line never saves it: what a change leaves out, the server keeps. After that `frontend/src/lib/business/cardReads.ts` asks only for the cards that changed, for every place that shows them (Board, Calendar, Discussion, Activity, My Planner). Each answer has two sums over all cards; when they do not fit what the page has, it reads the whole list again, and so does Refresh. The page keeps the last four projects in memory, or more while they have 3,000 cards together, and forgets them at sign-out or when the server refuses. The history behind the overview and the burndown comes once as well: a card is its own newest version (`cardHistory.ts`).

## Cards in the conversation

In `main` since 28 December 2026. Cards made in a Project also show where people are talking, so nobody has to watch the board. The Board keeps its own stack of new cards.

- **In the Project's Discussion** a card stands between the messages, at the moment it was made, with who made it. Cards made between two messages lie in one horizontal row, each newer one over the older; the card that came in or was claimed last lies open in front, and hovering, the arrow keys or a tap bring an older one out. It is drawn from the board's record (`GET .../tasks`), not posted as a message: it raises no unread count or push, cannot be replied to, and is not in message search. A change of column shows on the card, and while it is In progress with an assignee it carries that person's stamp ("Ana has claimed this card"). Archived and set-aside cards leave the conversation. A row draws its newest 40 cards until the rest are asked for. Cards from before the oldest loaded message, or after the newest one while newer messages are not loaded, appear once those messages are loaded. A docked Discussion shows the same.
- **In Activity**, cards other people make in any Project the account can open appear while Activity is open: one entry per Project ("Kai added 3 cards to #exhibition"), with the cards under it in the same overlapping row, their titles and the claim stamp. Titles show whatever the message preview setting says; that setting is about messages. The entry raises no badge, and leaving Activity clears it.
- **Activity can stand beside a chat.** "Open beside" in its bar (or on its tab's right-click menu, or Add panels on the rail) docks it as the `activity` panel, and what is pressed there opens on the stage. A docked Activity counts as open: it goes on collecting cards, and reads a Project's cards at each change, until it is unpinned. It can also float over the page; its cards move with it.
- Pressing the open card, here or in Activity, opens it on the Board.
- Both follow `room-content-changed` (above). Activity reads the cards with a plain request, never through `fetchChannel`, which would join the account to the Project. Code: `frontend/src/lib/projectCards.ts`, `components/message/CardRow.svelte` (the row), `components/message/StreamCards.svelte` (its place in the Discussion). Browser check: `frontend/scripts/cards-in-conversation-browser-smoke.mjs`.

## Posts, pages and pictures in the conversation

A new forum post, wiki page or gallery picture also stands between the messages of the Project's Discussion, at the moment it happened, and moves on when something happens to it.

- **What shows.** A post (a speech bubble) shows its title, a first line, its votes, how many replied and whether it is solved. A page (a sheet) shows its title and the lines that were edited last. Pictures that came between the same two messages make one row like the cards: "Eva, Finn and 28 others added 30 pictures". The row goes on past up to three messages while each picture comes within ten seconds of the last. Each picture shows how many comments it has. A reply or an edit moves the post or page down to where it happened, so ten edits are one thing. Pressing one opens it; on a phone the first tap brings a picture out from under the others. The Discussion raises no unread count for any of it and message search does not find it.
- **How they come in** is chosen on each device under Settings, Appearance: written (the default), dropped or flipped. It plays once, when it happens, not when somebody opens the Discussion later or scrolls back. Somebody who reads further up is not moved. With reduced motion, or in a hidden tab, things are simply there. Three pictures come at the normal speed and a crowd ever faster; each sounds the next note of a scale, at the volume of the notifications. The sound has its own switch and is silent during a call.
- **What stays hidden.** The list comes from `GET /api/projects/CHANNEL_ID/news?kinds=forum,wiki,gallery`, which only answers who may read the room, and a bot only for the pages it may read there. It carries short texts, never what stands between `||` marks. A picture marked as a spoiler, and every picture in a room with covered media, stays covered and without its name.
- **What it costs.** Nothing new is stored and no message is posted. An open Discussion asks after a `room-content-changed` event, at most once in 0.7 seconds and, while much is going on, once in 2 seconds, for all three in one read. An older server answers 404 and is not asked again.
- **Not there yet.** Activity does not show them. When a post was solved is not stored, so a post marked as solved stays where it stands.
- Code: `core/crates/wabi-server/src/api/project_news.rs`, `frontend/src/lib/projectNews/` (`news.ts` asks, `place.ts` decides where things stand, `moves/` holds the three ways to come in). Browser check: `frontend/scripts/news-in-conversation-browser-smoke.mjs`.

## Bot admission and wiki

The server owner creates a bot through `POST /api/bot/create` and retains the returned token securely. Project membership is explicit: `POST /api/bot/project-access` with `{ "botUserId": 123, "channelId": "ch_...", "allow": true }` grants one Planning/Lore project, and `allow: false` removes it. The owner authenticates that request with their account token; creating a bot, rotating its token and granting it a channel or Project (`allow: true`) also need the owner's password step-up from the last two minutes, sent as `X-Stepup-Token` (from `POST /api/auth/stepup`). Removing a grant, disabling a bot and allowing unprompted posts need no step-up. A bot cannot self-join any channel. Ordinary channels other than Projects are granted the same way through `POST /api/bot/channel-access` (same body), and `GET /api/bot/channel-access?botUserId=123` lists every ordinary channel a bot belongs to, including any it joined before this rule existed, so the owner can revoke them (in the app: Server Center > AI and bots, the … in the bot's row, [what each choice means](AI_CONNECTIONS.md#what-an-ai-may-do-in-a-channel)); DMs and groups the bot was added to are given only as a count (`privateChatCount`), not by id or name. The owner holds the bot's token (it is returned on create and on rotate), and with it can act as the bot and see every chat the bot is in; the list route does not hide that. DMs and groups cannot be granted to a bot; in one that uses experimental encryption a bot that is a member gets no key and cannot post ([encryption status](../ENCRYPTION_STATUS.md)), and a bot never counts as an admin. A bot chat post (`POST /api/bot/send-message`) must include `replyTo`, the ID of a message from a person in the same channel, at most 15 minutes old, that @-mentions the bot. Since it came into `main` on 24 December 2026 a guest's message never counts as a call (a bot the owner allowed to post without a call is not limited by this, and could still answer a guest by posting without `replyTo`), a bot answers one message once (a restart forgets this; since 25 December 2026, live since 26 December, it may send up to five posts to one message of a person), and in a room marked as an AI space another bot's message can be a call too ([limits](AI_CONNECTIONS.md#two-ais-in-one-room)); `POST /api/bot/unprompted` (same body; in the app, since 25 December 2026 and live since 26 December, "Posts on its own" in that same place) lets the owner allow untriggered posts for one bot in one granted channel. `GET /api/bot/audit?botUserId=123` returns the bot's audit log: posts, refused posts with reasons, owner actions and, in `main` since 24 December 2026, every forum, wiki and card write of the bot (ids only, no text); entries of DMs and groups carry only `privateChat: true`, without ids, unless the owner sets `bot_activity_log` to keep them (in `main` since 24 December 2026). Bot reads/writes use `Authorization: Bot <token>` and the same card and wiki routes as a person. `GET /api/bot/rooms`, for bot keys only, returns the community rooms that bot can open now (id, name, kind); private chats are neither listed nor counted. Project admission changes serialize with card and wiki mutations; each mutation rechecks current membership while holding that gate. A revocation that completes before a write begins denies the write. Disabling the bot token revokes further requests. Since it came into `main` on 24 December 2026, a bot's chat posts also meet the word filters, and its forum, wiki and card writes have two limits ([security model](../SECURITY-MODEL.md)).

For a disposable external-agent experiment, [the narrow Project bridge](../../scripts/wabi-project-agent.mjs) accepts `WABI_PROJECT_URL`, `WABI_PROJECT_CHANNEL_ID`, and `WABI_BOT_TOKEN` from its environment, then offers `list-cards`, `list-pages`, `create-card`, `set-card-status`, `claim-card`, `assign-card`, `create-page`, and `ping MESSAGE [REPLY_TO_MESSAGE_ID]`. It sends the token only as an HTTP header and never prints it. Use an owner-granted test bot and disposable project; the bridge is a convenience client, not a sandbox or a new permission system.

Wiki pages use `GET/POST /api/wiki/CHANNEL_ID/pages`; edits use `PUT /api/wiki/CHANNEL_ID/pages/PAGE_ID` with `expectedUpdatedAtMicros` from the page read plus title/body. Deletion uses `DELETE` at the same page URL with an `expectedUpdatedAtMicros` query parameter. Only the page's author, or a server moderator, admin or the owner who outranks the author, can delete a page (in a DM or group, only its author); channel or project roles do not count; any participant can still edit it. A stale edit or delete returns 409. Existing wiki revisions remain available. Wiki content is server-readable to the Authority; granting a bot access permits that bot to read the project's pages. Do not hand an agent a general account token or silently include personal Planner data in its context.

## Acceptance evidence and release boundary

A September 30 follow-up connected an actual Codex CLI session through the new
local stdio [Project MCP connector](../../scripts/wabi-project-mcp.mjs) to a
disposable Project on **wabi.chat**. It read/claimed a card, updated Notes and
read revision 3 back; a human browser verified bot assignment and the unchanged
human estimate. This demonstrates external Codex tools on the live board. The
new in-app owner connection panel is a local candidate, not shipped. Automatic
Wabi-to-Codex chat dispatch, comments and native coding-session recovery are
still unimplemented. Optional bounded card/wiki worker recovery is documented
in [Connections](PROJECT_CONNECTIONS.md). See [dated evidence](../testing/CODEX_AND_PERSONAL_ACCEPTANCE_2026-09-30.md).

The connector accepts a private version-1 connection JSON with `serverUrl`,
`channelId` and `botToken`, or the existing three WABI Project environment
variables. Launch it with `wabi-project-helper mcp --connection FILE`.
It exposes ten tools: `project_brief`, paged card/wiki indexes, card/wiki reads,
card create/claim/update and wiki create/update. No personal or Lore content is included. Read `project_brief`
first; writes require observed revisions or a stable create operation UUID.
Keep credential files outside Git and use one admitted service per intended
identity. A shared credential across chats does not identify independent workers.

Three focused server tests pass, including stale wiki edits and deletion, malformed card rejection, duplicate-operation conflict, project bot grant/revoke, a controlled bot edit attempt held behind the membership gate while removal completes, bot ping/history, and board replay after restart. The revoked edit is forbidden and leaves the saved revision unchanged. On a disposable loopback Authority, two human accounts and an admitted bot used the same board/wiki. The narrow bridge created a bot-attributed card and page, moved a card, and sent an attributed ping visible in human history. In a real browser, one human created a Project card, read the bot page, saved a human wiki edit, and sent a message in the Project Discussion view. A second disposable human then signed in, moved that card to Done, and edited its description; the first human signed back in and saw the change and 33% progress. A separate API read matched the saved editor ID to the second human. Settings Logout was repaired in the layout wrapper and exercised during both account switches. With a pinned People panel, the board reflowed and retained its New card action; the card editor listed the admitted bot and human members as assignees. Hermes and OpenCode 1.18.32/2.0.18 each completed a bounded free-OpenRouter task: read the shared board/wiki and create exactly one card through the admitted bot bridge. Independent human and bot reads confirmed all three cards and their bot attribution. The open browser board picked up the new cards through periodic refresh. Hermes needed a separate temporary local-terminal profile after its saved SSH configuration failed; the user explicitly approved this test, and normal runtime settings were preserved.

A disposable Iyoku Authority passed two-human/bot board and wiki access, attributed ping/reply history, stale-edit rejection, exact saved-state reads after restart, and bot revocation denying reads/writes without changing the saved human-readable card. The first debug binary lacked a self-contained frontend; the existing `field-embed` feature fixed that packaging issue. A real browser on Ronin then signed into Iyoku through an SSH tunnel and rendered the shared Project board and read the bot-created wiki page. The three focused tests also pass with `field-embed` enabled. Tim's live WabiDB Authority was audited read-only and was healthy; nothing was deployed or changed there.

See [the dated acceptance evidence](../testing/PROJECT_AI_WORKSPACE_ACCEPTANCE_2026-09-28.md) for artifact fingerprints, exact runtime versions, checks and limits. These are one-shot runtime experiments and an explicitly orchestrated bot ping/reply, not an installed AI chat listener, Pokee connector, durable worker scheduler, encrypted bot DM or worker/Authority failover. Release preparation and a Tim rollout remain separate work.
