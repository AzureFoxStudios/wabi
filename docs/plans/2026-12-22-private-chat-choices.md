# Private chat choices: pins, deleting a DM, file offers, bots

Date: 2026-12-22. State: built on `claude/private-chat-choices`, merged into the audit branch `claude/bold-pasteur-gfch5s` on 22 December. Not in `main`, not live.

It answers four questions the owner was asked about private chats (DMs) and groups.

| Question | The owner's choice | Task ids in `round8-build-order.json` |
|---|---|---|
| 23, pins | In a group everyone may pin | `q23-pin-any-participant-in-conversations` |
| 24, deleting a DM | Gone for the person who deleted it, and what was in it never comes back for them. The other person keeps theirs. Deleting one message still erases it for everyone | `q24-hide-dm-for-deleter-store-and-listing`, `q24-hide-dm-for-deleter-read-filter`, `q24-erase-dm-when-both-deleted`, `q24-delete-dm-dialog-says-for-you-only` |
| 25, direct file offers | Each person chooses: anybody, accepted friends, nobody | `q25-file-offer-setting-server`, `q25-file-offer-setting-ui` |
| 26, bots in a DM or group | A switch per chat | `q26-bot-workspace-toggle-server`, `q26-bot-workspace-toggle-ui` |

**Left for later:** a group leader with extra control over a group (the owner's "maybe" in question 23). Today every participant has the same pin power, and the existing group owner only adds and removes people.

`q24-expired-messages-never-return-on-reopen` was built earlier (`sweep_expired_channel`); its test stays.

## 1. Where the choices are kept

Three small JSON files in the data directory, read into memory when the server starts and changed through one helper, `src/sidecar_store.rs`:

| File | Holds | Missing | Unreadable |
|---|---|---|---|
| `conversation_hidden.json` | who deleted which DM, and since when its history is hidden from them | nobody deleted anything | every DM is closed to everyone, and leaves the lists, until the file is repaired and the server restarted |
| `conversation_bot_workspace.json` | which chats let bots change notes, whiteboards and the like | off everywhere | off everywhere (503 for a bot), people are not affected |
| `file_offer_policy.json` | who may send a person direct file offers | accepted friends | every offer is refused |

A change reads the file again first. When it cannot be read the change is refused and the file is left exactly as it is. A save writes a temporary file, flushes it, renames it and flushes the folder; memory follows only after that. Memory is what every check reads, because some checks run under the server-wide `retention_policy_lock`, where no file may be read. No WabiDB record changes.

## 2. Pins (question 23)

In a DM or group every participant who is not timed out or muted there may pin and unpin any message they can see. Server rank plays no part in a private chat. In a community channel the old rule stays: staff only, and only over a lower rank.

## 3. Deleting a DM (question 24)

### What is remembered

For each DM and account: `hiddenBeforeMicros` (the mark), `deleted` (still gone, or opened again), and `closedBoards` (whiteboards that existed at that moment). The mark is the later of the clock, one step past the newest message, and the previous mark, so a clock that went back does not bring a message back. If the mark then lies in the future, whatever is new in that DM is dated just after the mark until the clock has caught up. Otherwise it would count as deleted, and be erased.

### Two walls

1. **While the DM is deleted** the person has no access to it. `channel_access::require_access` answers "Channel access denied", exactly as for someone else's DM. Every REST route and socket event of a room asks it, so all are closed at once. The DM is not in their lists, gets no live message and wakes no phone. A new message from the other person does not bring it back. Only the person themself does, by opening a chat with that person again.
2. **After they open it again** they have access, but nothing from before the mark is there for them.

### Every way in, after reopening

| Way in | How old content stays hidden |
|---|---|
| Channel lists (`init`, `GET /channels`) | wall 1 (`discoverable_channels`) |
| `join-channel` first list, live-room buffer | filtered by the mark |
| `load-history`, also with a cursor pointing at an old message | filtered; `hasMore` turns false at the mark |
| `sync-newer` | filtered |
| `GET /messages/{id}`, `POST /following/poll`, `GET /channels/{id}/reactions` | `channel_access::history_cutoff` |
| Quotes: `replyTo` of a new message, live or loaded | removed for this person when it points at a hidden message or one the server does not know |
| Live `message-edited`, `message-pinned`, `message-deleted`, `emoji-reaction-*` about an old message, and changes of an old shared note | sent only to people who can see it |
| The history of the chat's message timer | the choice that held at the mark is told as the first one |
| A running game | the other person plays on; for this person there is no game |
| Edit, delete, pin, react on an old message by its id | "Message not found in channel" |
| Reporting an old message (the answer quotes it) | "no longer available", as for a deleted one |
| Shared notes, forum threads and posts, wiki pages with their versions, albums with their items, gallery works with feedback, incidents | made before the mark: not listed, and by id "not found" |
| Whiteboards and drawing reviews | a board that existed at the delete stays closed for this person, with its images and fonts. One board is one drawing, so an old and a new part cannot be told apart. A board the other person has open at that moment counts too, because the drawing may not be saved yet |
| Shared documents (`/workspace`) | a document made before the mark is not opened through the chat. A person's own documents, and ones shared with them by name, are not affected |
| Notifications | they carry no text; none is sent while the DM is deleted |
| Search | only on the device, over what the device was sent |
| Lore | binds to community rooms only, never to a DM |
| Exports | Wabi has no per-person export. The operator's backup holds everything, as before |
| Admin lists | no staff member, nor the owner, gains any view. An admin who deleted a DM of their own does not see its old files there. A file that was erased with its DM leaves the lists, so staff are not told that both deleted it; who compares an older list can still notice that the file is gone |

Not covered, and said plainly:

- a direct address of an uploaded file (`/uploads/...`) that somebody already copied opens for anyone who has it, as it does everywhere in Wabi while plain file links work (once the owner switches them off: anyone signed in who has it);
- messages that a device already decrypted or saved, screenshots, and the operator's backups;
- in an encrypted chat the server cannot see quotes inside a new message. The app shows a quote only when it has the quoted message.

Hiding is housekeeping, not confidentiality. The operator of the machine still has the data until it is erased, and the event log keeps the original records after that, as for every deleted message.

### When both have deleted it

"Everyone" means every person who is a participant now. A bot is not a person with a copy to keep, so **a DM with a bot or with your own AI is erased as soon as you delete it**. The bot is marked too, in the same save, so it cannot read in between.

Erasing removes: messages, shared notes, forum threads and posts, wiki pages, albums, gallery works, incidents (emptied and shown nowhere, there is no delete for them), unfinished uploads, a running game, the agreement to readable albums, whiteboards (emptied; the board goes on counting its versions, so a new chat can show that it was saved before), files uploaded to this DM (the link stops and the bytes go; since 24 December 2026 not when something outside the DM uses the file), the link of shared documents to this DM (the documents stay with their owners), the retention choice, the bot switch, and last the DM itself and its marks. The encryption mode of the pair is kept on purpose: an encrypted chat never becomes readable because it was deleted, and an AI can tell that a person closed the chat. Reports to moderators keep the copy the reporter handed in, until the report's own time runs out.

If one person deleted and reopened it, and the other deletes later, nothing is erased at once: the first still has the chat. The minute sweep then erases messages and notes that are before **both** marks, because nobody can see them any more.

### Order, locks and a crash

`create-dm` and `delete-dm` hold the membership gate for writing, so they never overlap each other or any admitted REST write, message, note or bot post. Inside it: `publication_gate` of the DM for the mark, so a message that is being sent is either delivered before the delete and then hidden, or sees the delete.

1. **The mark is saved.** This is the moment of the delete. Before it: nothing happened, and the person is told so.
2. The person's devices leave the room and are told `dm-deleted`. The other person is told nothing.
3. If everyone has deleted it: messages are cleared, then the other content, then the side files, then the DM row, then the marks.

A big chat is erased in turns of 40 things. The membership gate is let go between two turns, so nobody else on the server waits for the whole erase.

A crash or a failure

- before 1: the DM is as it was;
- after 1, not everyone deleted: complete;
- anywhere in 3, also between two turns: the marks are still there and say "everyone deleted it". Nobody can open it. The erase is repeated from the start by the next server start, by the minute sweep, or by opening a new chat with that person, whichever comes first. Every step can be done twice;
- after the DM row went, before the marks went: the same, the remaining steps run and the marks go.

A new chat between the two is made only after an unfinished erase is finished. If that fails the person gets "Failed to open DM" and nothing is made.

Both deleting at the same moment is two turns at the membership gate: the second one finds both marks and erases, once.

A DM that was deleted by an older version has no marks. It keeps behaving as before: opening it again shows messages that have not run out.

### The private chat with your own AI

`api/ai_private_chat.rs` keeps its rules: the AI never makes the chat again after the person deleted it. New here: its old messages are erased with the delete, and a chat whose erase is not finished counts as deleted for the AI.

## 4. Direct file offers (question 25)

`GET` and `PUT /api/file-offers/me` with `{"allowFrom": "anybody" | "friends" | "nobody"}`. Only the person themself; guests and bots get 403. The middle choice means accepted friends and is the default. A request that is still waiting is not a friendship, and a DM somebody opened with you is not one either.

The server checks `p2p-offer`. An answer or a network candidate passes only for an offer between the same two people that was let through; the server remembers those in memory for six hours. After a restart of the server a running transfer cannot look for a new network path. Sending to your own other device always works.

**What a refusal says.** One text for everything: "Direct file offers to this account are not possible right now." It is the same for a person who refuses, a person who does not exist, one who is switched off, and a guest. When the choices cannot be read, everybody gets one other text, whoever they asked for. An offer that is let through is silent whether the person is online or not, as before.

**Blocking.** Wabi has no list of blocked people today, in the app or on the server, so there is nothing to ask yet. Removing somebody as a friend closes the default. When a list of blocked people is built it must be asked before the setting; `file_offers::may_offer` is the one place.

A guest has no friends on the server, so by default a guest can send no offer and receive none.

## 5. Bots in a DM or group (question 26)

A switch per chat, off by default. Any person in the chat who is not timed out may change it; no guest, no bot, and no staff from outside. While it is off a bot in the chat can still read and answer when it is called, but cannot create, change or remove shared notes, whiteboard drawings, albums and their items.

The plan named notes, whiteboards and albums. Forum threads, wiki pages, gallery works and incidents of the same private chat follow the same switch here, because leaving them open would be a way around it. This only refuses more.

Turning it off waits for bot writes that were already let in, so after the answer no bot write lands. Every write that is let in and every refusal is a line in the bot activity log (`workspace_write`, `workspace_write_refused`), which masks private chats like every other line.

Added on 23 December: uploading a file into the chat and starting, joining or signalling in a call follow the switch too (see [small gaps](2026-12-23-small-gaps.md)).

The switch never gives a bot anything it did not have before this change. In the private chat with your own AI it adds nothing: the AI's connection has no tool for notes, boards or albums, on or off.

A deleted DM loses its switch; a new one starts at off.

## 6. Tests

Server: `tests/private_chat_choices_contract.rs` (all four features) and the older contract files. Frontend: unit tests beside each helper. A two-person browser run at desktop and phone width: `frontend/scripts/private-chat-choices-browser-smoke.mjs`.

Tests that were already there and changed, because the owner changed what they described:

- `timed_out_dm_participant_cannot_delete_the_dm` ended by asserting that one person's delete removed the DM for both. Its last line asserts the new behaviour. Nothing it checks about the timed-out person changed.
- `conversation_events_reach_only_participants_and_legacy_changes_do_not_lie` expected the other participant to be told of a delete. Now they are told nothing and keep the DM.
- Two transfer tests in `realtime_security_contract.rs` make the two people accepted friends first. Every assertion stayed.
- `messagePermissions.test.ts` said a member never sees Pin in a DM. It now says everyone in the chat does, and that community channels keep the staff rule.

`tests/private_chat_review_contract.rs` holds what an independent AI reviewer tried afterwards. It proved 16 gaps. None gave old text back. 13 are repaired; three are the call record and the two about bots below.

## 7. Not covered, on purpose

- Direct calls go from account to account, not through the DM. Deleting a DM does not stop them, as before. The record of the last call between the two (when, how long, who) also stays, for the two of them.
- With the switch off a bot can still upload a file into the chat, start a group call record and give its own agreement to readable albums. It could do so before, and files are part of how it answers. It cannot put such a file in an album.
- A bot account cannot sign in to the live connection the app uses, because sign-in refuses bots. The switch is therefore not asked again there.
- A file kept by its fingerprint (`/api/blobs`) can be shared by several rooms. Erasing a DM leaves such an entry alone.
- The main DM list has no Delete in its menu; it is in the DMs side panel, on a phone too (hold the DM, Open in side panel, then ⋯). That was so before this work.
- A new message after a delete gives the person who deleted the DM no sign at all. The owner may want to choose that again.
