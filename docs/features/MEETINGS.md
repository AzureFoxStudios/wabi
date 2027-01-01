# Meetings in a room

Somebody says when, the others say if they come. A meeting belongs to one server room (text, announcement, project) and stands between its messages where it was made; the next one is a line on top of the room.

**Maturity:** on a branch since 1 January 2027, not live. Tried in Chromium on Linux with a disposable server (`frontend/scripts/room-meetings-browser-smoke.mjs`), at computer and phone size. Not tried: a real phone, its calendar app, a push on a sleeping phone, Safari, the desktop app. The Spanish and Thai words have had no native reader.

## What people do

- **Make one:** paperclip › Make a meeting. What for, day, time, how long, a voice room, and either everybody in the room or up to 50 people by name. Everybody sees the time in the clock of their own device. Whoever is asked by name is told; a meeting for the whole room only shows there.
- **Answer:** Coming, Maybe or Can't; from half an hour before also "I'm 5 minutes late". An answer given without a signal shows at once and goes out later. If the meeting stands at another time by then, that answer does not count, and the person is told.
- **Move, change, cancel:** whoever made it, and staff of a higher rank. The switch that lets admins act on other admins doesn't reach meetings. Another time empties the answers and asks again whoever was asked by name or had answered. A cancelled meeting stays, crossed out, until a day after its time and for a week at most.
- **The knock:** ten minutes before, whoever said Coming or Maybe hears of it, in the open app or by push. From then on the line and the card have the button into the voice room. A meeting made or moved to less than ten minutes ahead sends no push for the knock; the open app still says it.
- **Put it in my phone's calendar:** a file with the meeting and an alarm of its own (`.ics`, RFC 5545). It is made on the device and nothing is sent anywhere. Wabi can't reach into that calendar: after a move the file has to be taken again, and it is meant to change the same entry; a cancelled meeting has to be taken out by hand.

Private chats and groups have no meetings, because the server would have to read them. A voice room and a room that keeps nothing (Live) have none either. Guests can answer but not make one. AI accounts are refused everywhere here for now.

## What others can see

Whoever can read the room sees the meeting, who was asked and who answered what. A voice room the reader may not enter is left out. A push says that there is something about a meeting, or that one begins in ten minutes, and in which room; it never says what the meeting is for. **Settings › Notifications** has a switch for it.

## How long it stays

A meeting stays readable after it is over, also in a room that forgets its messages; the form says so there. It is not removed by the room's message timer. It stands on top of the room until it is over. In the conversation it shows where it was made, as long as the messages around it are there; in a room that forgets them, until a day after its end. After that it is still stored, and only the API gives it out. Deleting the room takes its meetings out of reach like its cards and pages. As with other records, earlier states remain in the event log.

One constant decides how long: `READABLE_AFTER_DAYS` in `core/crates/wabi-server/src/api/meetings.rs` (`None`: as long as the room).

## For developers

| Operation | Endpoint | Body |
| --- | --- | --- |
| What lies ahead in every room open to the caller | `GET /api/meetings` | none |
| One room, up to a day after they are over; `?past=true` for older ones too (the last 200) | `GET /api/meetings/CHANNEL_ID` | none |
| Who can be asked | `GET /api/meetings/CHANNEL_ID/people` | none |
| Make | `POST /api/meetings/CHANNEL_ID` | `operationId` (UUID), `title`, `note`, `startsAtMillis`, `lengthMinutes`, `voiceChannelId`, `askedUserIds` (empty: everybody) |
| Change or move | `PUT /api/meetings/CHANNEL_ID/MEETING_ID` | `expectedRevision` and the fields above |
| Answer | `POST …/answer` | `coming` (`yes`, `maybe`, `no`), `lateMinutes`, `forStartMillis`, `pressedAgoMillis` (how long it waited on the device) |
| Cancel | `POST …/cancel` | `expectedRevision` |

- **Stored** as one event, `meeting_saved`, with the whole meeting as JSON behind the marker `WMT1\0`, in the index `meetings` (`core/crates/wabidb/src/projections/meetings.rs`). `revision` counts changes of the meeting, not answers.
- **An older server** does not know the event. It starts, shows no meetings and carries the saved ones along, so they are back with a server that knows them. After a crash the newest ones may be only in the log, and the older server passes over them; stop the server in the ordinary way before going back. This follows from how snapshots are saved and has not been rehearsed with two programs.
- **Told live** by `room-changed` with the kind `meetings`. The page reads everything once when it connects and after that only a room where something changed; a room nobody has open waits a few seconds, so that several answers become one read. Opening a room asks for nothing, unless its messages on screen go back more than a day: then it reads the older meetings, once.
- **Limits:** 20 meetings of one person in a room (cancelled ones count while they show), 50 people by name, two years ahead. One person's news reach another by push at most every four seconds.
- **On the device:** `localStorage`, one entry for each server and account, removed on signing out (`frontend/src/lib/meetings/book.ts`).
- **The knock** is `core/crates/wabi-server/src/meeting_knocks.rs`: it looks every 30 seconds, and notes in the record that it knocked, so that a restart doesn't knock twice.
