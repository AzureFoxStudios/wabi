# Rehearsal of the next update, second time

**The sure way back to the older version is the backup made right before the update, and then everything written since the update is lost.** After an ordinary stop the older version also starts on the newer data, but not after every crash, and not with everything as it was: see [what going back costs](#what-going-back-costs).

24 December 2026. From the version that runs on the live server (`f66c6aa`) to
the audit branch at `50d45c96`, and back; then once more, shorter, with the newest state of that
branch (`dce03f76`), and [a third time on 25 December](#a-third-time-with-the-repairs-of-25-december). The first rehearsal was a day earlier: [23 December](2026-12-23-update-rehearsal.md).
What it explains in detail (missing files, keys) is not repeated here.
Steps 3, 7 and 8 are because of the repairs of [25 December](../audits/2026-12-25-fresh-review.md).
Everything was done by an AI agent with made-up people and made-up content on a test
machine, in a network without any way out. Nothing touched the live server.

## In plain words

- **The update goes well.** No message, file, vote or setting was lost, there and back.
- **The first start takes about two seconds longer than usual** with 100,000 messages, once. The server counts the forum votes again. After that it starts as before.
- **Going back became easier.** After an ordinary stop the old version now always starts. Only after a crash, soon after somebody added a picture to an album, it does not.
- **The backup right before the update is still the only way to get everything exactly as it was.**
- **Tell your people one thing: old messages can be read again.** Before, a room showed its last 100 messages. Now everybody who may enter a room, guests too, can read back to the first message it still keeps.
- **It is as fast as before or faster for the people who use it.** One thing takes noticeably longer: deleting a message **with a file**, about 5 hundredths of a second with 100,000 messages. The server looks first whether anything else still uses the file. Nobody else has to wait for it.
- No fault was found in Wabi itself. Three sentences in the runbook were wrong or missing, and are repaired.

## What to do, in order

1. **Look at three things before you begin.**
   - Is there room on the disk for a copy of the whole `data` folder and the uploads?
   - Is `WABIDB_ROOT_KEY` in your `.env`? Then leave it exactly as it is. If it is not there, do not add it.
   - Are there old rooms that new members or guests should not read back to the beginning? Set who may enter them, or how long they keep messages, now.
2. **Write down which version runs now.** You need it to go back.
3. **Write down which bots post by themselves,** without being called: a news feed in a forum, a daily summary. They need step 7 right after the update.
4. **Stop the server and copy its data**, all of it, never single files: [the stopped backup](../deployment/BACKUP_AND_RECOVERY.md#safest-supported-backup-stop-copy-start). This takes longer than the update.
5. **Put the new version in place and start it.** Give the first start time, and do not stop it:

   | Messages on the server | First start | Every later start | Old version |
   |---|---|---|---|
   | 2,000 | 0.2 s | 0.1 s | 0.1 s |
   | 100,000 | 2.8 s | 0.9 s | 0.9 s |
   | 100,000, and the server has to read its whole log again (the longest it can take) | 6.0 s | | |

   Count on about 3 seconds for every 100,000 messages, more on a slow disk. Stopping took less than a tenth of a second. Putting the new program or container in place is not counted.
6. **If it does not start, read the message.** It names a file or a key and says what to do. Do not delete anything to get past it. The most likely one: the key in `.env` is not the one the data was written with ([the wrong root key](../deployment/BACKUP_AND_RECOVERY.md#the-wrong-root-key)).
7. **Let the bots of step 3 go on:** Server Center › AI › "Rooms a bot may use", choose the bot, and switch on "May post here without being called" for each room it posts in. Only the owner can, and it asks for no password. Without it a feed is refused at its next thread when the last ten threads of the room are all by bots and no member started one or replied since. In chat nothing changes: a bot that you allowed to post there unasked still may.
8. **Reload the app everywhere,** and tell your people to do the same. A tab that is still open from before works, but on a whiteboard it stores only the last stroke of a paint layer, and what others painted there can be lost.
9. **Sign in and look:** open a few rooms, a private chat, a picture, a forum thread.
10. **Open Admin › Rules overview once.** It lists every rule as it holds now, and names damaged files.
11. **If a room is marked "AI space", look at Server Center › AI.** AIs answer each other there now, within limits. This can cost money.
12. **If the server ever had another owner,** look through the invitations. One that the earlier owner made before this update still works. From now on they end with a handover.
13. **Keep the backup** until you are sure that you stay.

## What is different right after the update

People stay signed in. The app connects again by itself. The whole list is in the runbook:
[what changes by itself](../deployment/BACKUP_AND_RECOVERY.md#what-changes-by-itself-with-the-update-of-december-2026).
New since the first rehearsal:

| What people notice | Why |
|---|---|
| Community rooms can be read back to the first message, with reactions and a list of all pins | The old version stored these messages and could not show them |
| Some forum scores are lower | The old version counted every press of a button. Now each account has one vote, and can switch it. All AIs of one member have one vote together. Your bots count as yours |
| AIs' votes are gone in a forum that is closed to AIs | They stay stored and count again if you open it to them |
| The file of a deleted message answers "removed" | Only for messages deleted from now on, and only if nothing else uses the file |
| The files of a deleted room answer "removed" | The same |
| A new switch in Admin › Storage erases the files of deleted messages from the disk | **It is off.** Until you switch it on, nothing is erased |

What stays as it was: files of messages and rooms deleted **before** the update stay open for
anybody who has the address. Recovery codes made before the update still work, each once.

## What going back costs

| When | What to do | What it costs |
|---|---|---|
| The new version was stopped in the ordinary way | Start the old version on the same data | Nothing is lost. While the old version runs, pictures added to albums since are not shown, new rules have no effect, and what it lists under "take care" below |
| The new version crashed soon after a picture was added to an album | The old version says "unknown record version 2" and does not start. Start the new version again, stop it in the ordinary way, then start the old one | Nothing |
| You want everything as it was, the old forum scores too | [Take the update back](../deployment/BACKUP_AND_RECOVERY.md#taking-back-an-update-on-the-same-machine) with the backup | Everything written since the update |

**Take care while the old version runs on newer data:**

- Every uploaded file opens for anybody who has its address, also if you had switched that off. Closed files stay closed, and erased files stay erased.
- A DM that somebody deleted is back in their list.
- The Reference Desk can be read without signing in, also if you had hidden it.
- It counts every press of a vote button again. After a crash it can also show the old scores again. Going forward counts everything properly once more.
- Never follow its advice to "quarantine" something. That throws the picture's entry away for good.

Going forward again always worked, and then everything was back.

## What was tried, and what came out

Three made-up servers, filled through the doors people use: one with everything and every setting
changed, one with no setting changed, one with 100,000 messages. 18 kinds of people then looked at everything they can open.
New this time: forum votes pressed again and again and switched, by people and bots; files used once, twice, in an album, on a wiki page,
in a deleted message, in a deleted room and in a reported message; albums in a chosen order; private chats of 120 to 230
messages with changes far back; more devices for notifications; recovery codes and handovers; every small file cut in half.

| What people see, compared | Answers | Differences no document announces |
|---|---|---|
| Old version, restarted twice | 47,465 | 0 |
| Updated, and after a second start (everything) | 47,465 each | 0 |
| Updated, and after a second start (no setting changed) | 47,465 each | 0 |
| Updated, and after a second start (100,000 messages) | 7,911 each | 0 |
| Updated after a crash | 47,465 | 0 |
| Updated without the snapshot | 47,465 | 0 |
| Back at once, and forward again | 47,465 each | 0 |
| Back at once, the snapshot is missing, and forward again | 47,465 each | 0 |
| Back after using everything new (stopped in the ordinary way), and forward again | 48,761 each | 0 |
| The same, stopped with nobody connected | 48,761 each | 0 |
| The same, killed hard later | 48,761 each | 0 |
| The same, killed hard at once: the old version refuses; forward again | 48,761 | 0 |
| Back after everything new except pictures in albums, and forward again | 48,761 each | 0 |
| Back after nothing but chat, killed hard, and forward again | 47,465 each | 0 |
| Backup restored elsewhere, and put back in place | 23,732 each | 0 |

- **Everything stored** was compared as well, 43 times, up to 202,068 rows at once: every row, every upload byte for byte, every small file value by value, and the database built again from its log. Nothing was lost.
- **Messages the server had accepted when it was killed:** 2,564 of 2,564 are there, also after going back and forward.
- **After people used the old version for a while,** exactly what they wrote was new. 21 things people do (and must not be able to do) were tried 10 times and were right each time.
- **More than a comparison:** `expect.mjs` knows who voted what and asks for every score, for the first message of a long room, for a pin and a reaction far back, for the order of every album. All were right.
- **Files:** a file closed with its last use and never before. With the owner's switch on, the bytes of a deleted message's file went, those of a file used elsewhere stayed, and those of a reported one stay until the report is closed.
- **Who owns the server:** used codes stayed used and unused ones worked, in both versions. After a handover in the new version the earlier owner's invitations had ended, and the new owner was told which bots have an old key.

**Would it notice a loss?** 43 kinds of damage were done on purpose, one at a time: 33 before the update, 8 after the new version was used, 2 to who owns the server.
Among them: a vote, a score, the place of one picture in an album, a line far back in a private chat, one phone, one recovery code, a closed file that opens again. **All 43 were noticed.**

### Small files, missing or cut in half

Missing files behave as [the first page says](2026-12-23-update-rehearsal.md#the-files-beside-the-database). Cut in half, at the first start of the new version:

| File | What happens |
|---|---|
| `bots.json`, `server_center.json`, `channel_retention.json`, `ai_connections.json`, `upload_registry.json`, `blacklist.txt`, `wabidb/root_key` | **Does not start**, and says which file it is |
| All others | Starts, and opens nothing: staff rooms, private chats and human spaces stayed closed, a banned member stayed out |

What was left of each file was kept.

## The speed

Both versions by turns, seven rounds, nothing else running, the same made-up data (100,000 messages, 500 members, 300 rooms).
"Old" and "New" are the middle, in brackets the slow end. Measured with `50d45c96`.

| Milliseconds, if nothing else is said | Old | New | Judgement |
|---|---|---|---|
| **Slower** | | | |
| deleting a message with a file | 1.6 (2.3) | 46 (50) | slower. Grows with the number of messages |
| list of 40 forum threads | 1.6 (2.8) | 2.1 (3.4) | slower by 26 %. It looks up who voted |
| voting | 2.6 (3.8) | 2.8 (4.2) | probably slower by 8 % |
| raising or lowering who may enter a room, 200 connected | 7.6 (12) | 9.0 (11) | probably slower by 18 %. Explained [last time](2026-12-23-update-rehearsal.md#the-speed) |
| **The same** | | | |
| start | 1,029 | 961 | same |
| connecting | 11 (18) | 10 (17) | same |
| room list of 300 rooms | 4.1 (6.2) | 3.6 (5.3) | same or cannot tell |
| loading 50 messages, opening a room | 0.9 (1.1) | 0.9 (1.2) | same |
| reading a private chat ten pages back | 13 (15) | 12 (14) | same |
| a forum thread | 1.2 (1.5) | 1.3 (1.6) | same |
| deleting a message without a file | 1.9 (2.7) | 2.0 (2.6) | cannot tell |
| a message appears while messages with files are deleted | 2.6 (5.1) | 2.5 (4.8) | same |
| **Faster** | | | |
| one picture | 23 (45) | 1.0 (1.5) | faster by 96 % |
| a gallery of 60 pictures | 280 (364) | 20 (34) | faster by 93 % |
| 20 members, eight write: messages a second | 225 | 517 | more than twice |
| 500 members, eight write: messages a second | 182 | 260 | 43 % more |
| 500 members: a message appears | 13 (24) | 8.0 (13) | probably faster by 38 % |
| a role changes, 200 connected | 26 (50) | 8.9 (13) | faster by 65 % |
| a ban is lifted, 200 connected | 42 (44) | 4.0 (5.2) | faster by 91 % |

The two small differences the first page wanted looked at again, the start and loading 50 messages, are gone: they were chance.

**Memory,** ten minutes of use, one run each, a rough size: old from 93 to 176 MB with 47,332 new messages, new from 110 to 217 MB with 90,653.

## The differences that are meant

Each has a rule with its document in `scripts/update-rehearsal/announced.mjs`. New since the first rehearsal:

- Forum scores by voter, whose votes a score holds, and your own vote: [forum scores](../deployment/BACKUP_AND_RECOVERY.md#version-compatibility).
- Community rooms page back to the beginning, messages come with their reactions, and a room gives its list of pins.
- A room opens with 50 messages in place of 100 and fetches the rest when somebody scrolls up. The 50 are the same.
- The room list says which rooms you joined, an encrypted group says which AIs are in it, a project says which AI cannot take a request.
- Four doors only the new version has: the owner's unused recovery codes, the owner's list of bots, one's own Lore rights, and the switch to erase files. Everybody else is refused.

## Faults

**In Wabi: none found,** so nothing in the server was changed.

**In the runbook, repaired:**

| What it said | What is so |
|---|---|
| The old version shows the newer forum scores after going back | Only when it finds a snapshot of the newer version. After a crash it can show the old ones |
| A damaged `jwt_secret` stops the start | Only an empty or very short one. Half a key looks like another key: the server starts and everybody signs in again. Nothing opens |
| (nothing) | That old messages of community rooms can be read again. It is in the list now |

**No question for the owner came out of this.**

## Once more with the newest state

The audit branch at `dce03f76`, with the closing of the audit list, the final review and the repairs of the second walk in it. The short
rehearsal (`--messages 2000`), all parts, there and back. (It was also run at `04f56fac`, with the same result.)

- **No difference that no document announces**, in any part. Everything stored was compared 40 times. 2,668 of 2,668 messages were there after the hard kills.
- **One new meant difference:** an album of a private chat answers outsiders "not found" and no longer "access denied", so nobody can count such albums ([the closing page](../audits/2026-12-24-audit-closing.md)).
- **All 43 kinds of damage were noticed** here too.
- **A bot key that was renewed while the old version ran** is not called an old key after going forward again.
- **Refused after a crash:** the old version did not start, the new one was started and stopped once, and then the old one started with everything in place.
- **Start:** a tenth of a second with 2,000 messages.
- **Speed,** a shorter check at `04f56fac` with 20,000 messages and up to seven rounds: the same picture. Deleting a message with a file took 18 ms there (old: 1.8), so the time does grow with the number of messages. Memory after the start: 54 MB (old: 50).

**New in this state: each account has a budget for what it sends over the live connection.** A person does not reach it.
A program that never pauses does: after about 300 messages in one go it gets one through every 20 ms, and after about 200 pages
of old messages one page every 30 ms. Nothing is dropped, it waits its turn.

**After a restart everybody's app connects at once.** One address may open 200 connections in one go, then 20 a second. Behind a
proxy that `WABI_TRUSTED_PROXIES` does not name, everybody together may open 2,000, then 200 a second. Apps that are
turned away try again by themselves. This is read from the code and its tests, not tried with so many people.

## A third time, with the repairs of 25 December

From `f66c6aa` to the newest state of 25 December 2026, with the power-cut repairs of the database and the repairs of
[the fresh review](../audits/2026-12-25-fresh-review.md) in it. Again the short rehearsal (`--messages 2000`), all parts, there and back.

- **Nothing was lost.** 1,103,358 answers were compared, and everything stored, there and back. 442 of 442 messages accepted before a hard kill were there.
- **One new meant difference:** with the sign-in comes the list of calls that ring for you. It is empty when nobody calls, and the older version has none.
- **After a restore the guests were gone,** two of them, with their places in rooms. That is how both versions treat a guest who is signed out and does not come back; the messages stay. The runbook says it now.
- **The one case where the old version does not start is still the same:** a crash right after somebody added a picture to an album. The new version starts again after it.
- **The version of `f66c6aa` does not always save its state when it is stopped.** The next start then reads the rest from the log, and nothing is lost. The new version always saves it.
- **Speed,** both release programs by turns, five rounds, 20,000 messages, with the power-cut repairs in the new one: the same picture as before. Twenty people, eight of them writing, get through 603 messages a second (old: 238); with 500 people it is 256 (old: 178). Opening a room, reading back and connecting are the same. Slower are deleting a message with a file (18 ms, old: 1.7), the list of 40 forum threads (2.3 ms, old: 1.6) and probably the start (0.36 s, old: 0.33). Memory after the start: 54 MB (old: 50). The disk was that of the test machine; on a slow disk saving can cost more than here.
- **One sentence of the runbook was too short.** Data that was just written with another key can be refused, not only warned about, when that state was not saved. [The way out](../deployment/BACKUP_AND_RECOVERY.md#the-wrong-root-key) is in the runbook now, and the rehearsal walks it every time.

## What was not rehearsed

- Real data, the live server, Docker, Podman, Windows, a real phone, the desktop app, a screen. The comparison is of what the server answers.
- A member's own AI that votes: the AI apps have no tool for it. That all AIs of one member share a vote has its own tests.
- A real push message, a real AI account, a real call, Lore.
- Power loss. "Killed hard" means the program, not the machine.
- More than 500 members, and more than 100,000 messages. Deleting a message with a file will take longer there.
- The first visit in a browser. It was measured again elsewhere: [the first visit](2026-12-23-first-visit.md).
- Both programs were built with `xlsx` from npm, because this machine cannot reach the pinned address. The server does not use it.

## Doing it again

`scripts/update-rehearsal/README.md`. It takes about a quarter of an hour when the parts run side by side.

