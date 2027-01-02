# Meetings in a room

Somebody says when, the others say if they come. A meeting belongs to one server room (text, announcement, project) and stands between its messages where it was made; the next one is a line on top of the room.

**Maturity:** live since the evening of 2 January 2027. The server has its own tests; page and server ran together in Chromium on Linux, with three accounts, at computer and phone size (`frontend/scripts/room-meetings-browser-smoke.mjs`), up to two people connected in the voice room. Not tried: a real phone, its calendar app, a push on a sleeping phone, Safari, the desktop app. The Spanish and Thai words have had no native reader. **Finding an hour together** is not live yet.

## What people do

- **Hop in now:** paperclip › Hop in now. One press into a voice room, no hour and no answers, and nothing about it is stored. The entry names the room: the one where most people are, else the one with this room's name, else the first. Nobody is told; the others see you in the voice room. Whoever is in another voice room leaves that one.
- **Make one:** paperclip › Make a meeting. Day and time are filled in and nothing has to be typed. Who is asked: everybody in the room, or up to 50 people by name. Folded below: how long, a voice room, a note, and how long it's kept. Everybody sees the time in the clock of their own device. Whoever is asked by name is told; a meeting for the whole room only shows there.
- **Find an hour together:** in the same form, "Don't know when?". Instead of a day and a time, whoever asks picks the next 7 days, the week after, or both. Everybody who was asked gets "When can you?": a field for each morning, afternoon and evening, nights and single hours if they want them, in their own clock. A tap marks; on a computer the mouse paints over the hours. The next question begins with what was marked last time; that usual week stays on the device. Hours marked without a signal are kept there and go out later. They can be changed as long as nobody has picked. "None of these work" is an answer too.
- **Pick the hour:** the card in the room lists the hours that fit: most people first, then those that are in nobody's night (23:00 to 7:00), then the soonest. Only whoever asked takes one, with one press, and it becomes a meeting. Whoever had marked that hour is asked for it, not counted as coming: "I could" is no yes. Until they answer, the meeting lists them under "Said they can", not under "No answer yet". Asked by name, people hear of the question, and whoever asked hears when the last of them has answered; nobody waits for somebody who left the room. Nobody has picked by the end of the last day: the question is gone.
- **Answer:** Coming, Maybe or Can't; from half an hour before also "I'm 5 minutes late". An answer given without a signal shows at once and goes out later. If the meeting stands at another time by then, that answer does not count, and the person is told.
- **Move, change, cancel:** whoever made it, and staff of a higher rank. The switch that lets admins act on other admins doesn't reach meetings. Another time empties the answers and asks again whoever was asked by name or had answered. A cancelled meeting stays, crossed out, until a day after its time (sooner where things are kept for less) and for a week at most.
- **The knock:** ten minutes before, whoever said Coming or Maybe hears of it, in the open app or by push. From then on the line and the card have the button into the voice room. A meeting made or moved to less than ten minutes ahead sends no push for the knock; the open app still says it.
- **In the open app** news of a question or a meeting comes as a notice at the bottom, except while the button it is about is on the screen already, because it would cover it.
- **Put it in my phone's calendar:** a file with the meeting and an alarm of its own (`.ics`, RFC 5545). It is made on the device and nothing is sent anywhere. Wabi can't reach into that calendar: after a move the file has to be taken again, and it is meant to change the same entry; a cancelled meeting has to be taken out by hand.

Private chats and groups have no meetings, because the server would have to read them. A voice room and a room that keeps nothing (Live) have none either. Guests can answer but not make one. AI accounts are refused everywhere here for now.

## What others can see

Whoever can read the room sees the meeting, who was asked and who answered what. A voice room that is not in the reader's own list of rooms is left out; one they have never been in is shown, because a press lets them in. A push says that there is something about a meeting, or that one begins in ten minutes, and in which room; it never says what the meeting is for. **Settings › Notifications** has a switch for it.

Who can when is seen by whoever was asked and whoever asked; if the whole room was asked, by everybody in it. Whoever asks can choose "Only how many" instead: then nobody gets names, they themselves neither, only how many could begin at each half hour. Between two people a number says who it is, and the form says so. Of more than 50 people Wabi only ever tells the number. Somebody in the room who was not asked sees that an hour is being looked for, with whom, and nobody's hours. Who had marked the hour that was taken is seen in the meeting by the same people, and by nobody where only numbers were promised.

## How long it stays

Whoever makes a meeting picks how long it is kept after its end, on the steps that rooms have: 24 hours to 90 days, or until somebody throws it away. Nobody picked: exactly as the room does it, counted from the end of the meeting, because whoever set a room to forget after a day promised that to the people in it. The form says the day, the meeting says it too ("Gone on Tuesday, 12 January", on the last day in hours), and whoever may change the meeting can still choose again after it is over, but nothing that would be gone at once. A cancelled one goes by itself: a day after its time, sooner where things are kept for less, and within a week in any case.

- **Take it along:** "Save as a file" (Markdown) and "Copy", for everybody who can read it. Both are made on the device.
- **Throw it away:** whoever may change it, once it is over. One that lies ahead is cancelled, and stays crossed out so that people hear of it.
- **Find it again:** between the messages while those are there, and under "Earlier meetings": in the form, behind the line on top of the room, and for guests behind the paperclip. Whoever can only read a room has the line and the messages.

Everybody's hours are erased from the server's database as soon as an hour is taken, the question is thrown away (by whoever asked, or who may take away other people's messages there), or its last day is over. Of the question a row with its number, room, maker and moment is left for 30 days. Where names showed, the meeting keeps who had marked the hour that was taken, for as long as it is kept itself; moving it, making it longer or asking more people drops that, and whoever is no longer asked, or has left the room since, is not shown in it.

A meeting whose time is up, or that was thrown away, can't be read by anybody through Wabi any more. What it said and who came is also erased from the server's database: before the press is answered when somebody threw it away, within about a minute after its time when its time is up (the server looks once a minute, and right after it starts). Backups made before that still have it. An open page that had read an older one can show it up to ten minutes longer after somebody else threw it away; after its time it shows none. The room's own message timer does not touch meetings; deleting the room erases them with everything else in it.

## For developers

| Operation | Endpoint | Body |
| --- | --- | --- |
| What lies ahead in every room open to the caller | `GET /api/meetings` | none |
| One room, up to a day after they are over; `?past=true` for older ones too (the last 200) | `GET /api/meetings/CHANNEL_ID` | none |
| Who can be asked | `GET /api/meetings/CHANNEL_ID/people` | none |
| Make | `POST /api/meetings/CHANNEL_ID` | `operationId` (UUID), `title`, `note`, `startsAtMillis`, `lengthMinutes`, `voiceChannelId`, `askedUserIds` (empty: everybody), `keepFor` (left out: as the room does it) |
| Change or move | `PUT /api/meetings/CHANNEL_ID/MEETING_ID` | `expectedRevision` and the fields above |
| Answer | `POST …/answer` | `coming` (`yes`, `maybe`, `no`), `lateMinutes`, `forMove` (`moves` of the meeting the person saw), `pressedAgoMillis` (how long it waited on the device) |
| Cancel | `POST …/cancel` | `expectedRevision` |
| Keep longer or shorter, also when it is over | `POST …/keep` | `keepFor`: `1h` to `365d` in whole hours, or `forever` |
| Throw away, when it is over | `DELETE /api/meetings/CHANNEL_ID/MEETING_ID` | none |
| Look for an hour | `POST /api/meetings/CHANNEL_ID/questions` | `operationId`, `title`, `note`, `lengthMinutes`, `voiceChannelId`, `askedUserIds`, `keepFor` as above, `showsNames`, `firstMillis` (the first half hour), `halves` (how many, two weeks at most) |
| When I can | `POST …/questions/MEETING_ID/hours` | `free` (base64, one bit for each half hour, the first one lowest; none set: none of them works), `utcOffsetMinutes`, `pressedAgoMillis` |
| Take an hour | `POST …/questions/MEETING_ID/take` | `startsAtMillis`; the answer is the meeting, with `couldUserIds` (who had marked that hour and has not answered yet; left out when there is nobody to name) |
| Throw the question away | `DELETE …/questions/MEETING_ID` | none |

Both lists carry the open questions in `questions`, next to `meetings`; a server without them leaves the field out, and the page then offers only day and time.

- **Stored** as JSON behind the marker `WMT1\0` (`core/crates/wabidb/src/projections/meetings.rs`): a meeting as the event `meeting_saved` in the table `meetings`, every answer as the event `meeting_answered` with a row of its own in `meeting_answers` (room, meeting, person), so that a yes does not write everybody's answers again. An answer counts for one `moves` of the meeting; moving it clears nothing. `revision` counts changes of the meeting, not answers. What ran out is erased by the event `meetings_ended` (room, numbers, moment): the change itself looks once more whether each of them is over by that moment, and takes at most 100 rows. Of a meeting that is gone a row with its number, room, maker and moment is left for 30 days, so that a request that comes twice makes no second one.
- **A question is no meeting:** it has the tables `meeting_questions` and `meeting_hours` (room, question, person; `core/crates/wabidb/src/projections/meeting_hours.rs`) and the events `hours_asked`, `hours_given` and `hours_erased`. Taking an hour writes `meeting_saved` and `hours_erased` in one change, both or none, and the meeting has the question's number, so that two presses make one meeting. What fits is worked out on the page (`frontend/src/lib/meetings/hours.ts`).
- **An older server** (with the one database, but without meetings) leaves both tables alone and shows none of it; a server that knows them has them again. Tried back and forward on a copy of a real server. See [going back](../deployment/BACKUP_AND_RECOVERY.md#going-back-after-somebody-made-a-meeting).
- **Told live** by `room-content-changed` with the kind `meetings`. The page reads everything once when it connects and after that only a room where something changed; a room nobody has open waits a few seconds, so that several answers become one read. Opening a room asks for nothing, unless its messages on screen go back more than a day: then it reads the older meetings once, and again after the connection was away. An answer in the room does not reread them.
- **Limits:** 20 meetings of one person in a room (cancelled ones count while they show, and everything made in the last hour), 50 people by name, two years ahead. Making, changing, keeping and answering count towards what one account writes in an hour (`writing_limits.rs`); cancelling and throwing away are never refused for it. One person's news reach another by push at most every four seconds.
- **On the device:** `localStorage`, one entry for each server and account, removed on signing out (`frontend/src/lib/meetings/book.ts`).
- **The knock** is `core/crates/wabi-server/src/meeting_knocks.rs`: it looks every 30 seconds, and notes in the record that it knocked, so that a restart doesn't knock twice.
