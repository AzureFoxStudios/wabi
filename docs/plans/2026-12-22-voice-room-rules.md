# Voice rooms follow the owner's rules about who may speak

Status: built, and merged into `claude/bold-pasteur-gfch5s` on 22 December. Not in
`main`, not live. Written before the code.
Owner's answers: questions 19, 20 and 21 in
`2026-12-12-authorization-build-decisions.md`. Tasks: the nine `q19-`, `q20-` and
`q21-` records in `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`.

## What a person will notice

1. A mute or deafen that staff put on somebody in a voice room also holds in the
   breakout rooms under it, and is lifted in the room where it was put.
2. A person's own mute and deafen come along when they move, or are moved.
3. A mute that came only from the room ("everybody starts muted", "listen only")
   does not come along.
4. A listen-only room says who may still speak: only the owner; the owner and
   admins; or the owner, admins and moderators.
5. Somebody who cannot speak is told why. Staff can see in which room a mute was put.

## Staff mutes and deafens (question 19)

Nothing new is stored. The record stays "this person, in this room". Whoever asks
"is this person muted in room X?" now gets the answer for X **and the voice rooms
above X** (`voice_lineage`: at most 32 levels; a missing room or a loop above X is
an error, and every caller refuses on an error). Chat, reactions, joining, the
built-in relay, browser-to-browser shares and LiveKit all ask that one question,
so all of them follow. A folder is not a voice room and ends the walk.

- **Placing or lifting** refreshes the list of people and the LiveKit permissions
  in every room below too.
- **Lifting from below** is refused with "lift it there", before any other check.
- **Unlinking**: an admin cannot take a room out from under a voice room while a
  mute or deafen in the rooms above it is in force. The owner can.
- **Linking** a room under another one can start a mute there. The people in it
  are refreshed at once.

## A person's own mute and deafen

The server keeps them per device, in memory. They are carried on a self-move, a
move by staff and the closing of breakout rooms. The app joins the new room again
after a move, and that join used to reset them; the join now carries them, and for
an app that does not send them the server keeps what it had for that device.
`room_mode` marks a mute that only the room caused; it is not carried.

## Moves by staff

Today a move by staff, or closing the breakout rooms, puts the person in the new
room without reading that room's rule. An altered app that never joins again could
speak in a listen-only room that way. A move by staff now reads the destination
like a join does, except the limit on the number of people. It never turns a
listener into a speaker. A destination whose rule cannot be read refuses the move.

## Listen-only rooms (question 21)

| Stored choice | Room is listen-only | Room is not listen-only |
|---|---|---|
| `owner` | only the owner speaks | no effect now |
| `admins` | the owner and admins | no effect now |
| `moderators` | the owner, admins and moderators | no effect now |
| nothing | **only the owner** | counts as `admins` |

- When somebody makes a room listen-only and no choice was ever stored, `admins`
  is stored with it.
- The owner always speaks. This is the one change for an old listen-only room:
  until now it silenced even the owner. For everybody else it stays as strict.
- Only the owner may choose `owner`, change away from it, or open or close a room
  for which it is chosen.
- A timeout or a staff mute still wins over the choice. (Changed later the same day on
  `claude/mutes-and-timeouts`: a timed-out person cannot be in a voice room at all, so
  `listenOnlyReason` is only `room` there. See
  [mutes and timeouts](2026-12-22-mutes-and-timeouts.md).)
- A change counts from the next time somebody joins, like every entry rule today.
- A role that cannot be read means: listens.

**Where it is stored.** Not in `voice_policies.json`: the previous version would
drop a field it does not know from every room the next time anybody saves any room.
It goes into its own file, `voice_listen_only_speakers.json`, which the previous
version leaves alone. Missing file: "nothing" in the table. Unreadable, or a word
it does not know: every voice join is refused, like `voice_policies.json` today. The
choice is written before the room's rule, so a crash between the two leaves the old
rule in place.

## Browser-to-browser shares (question 20)

A mute sends `screen-share-stopped` to the others in the room and in the rooms
below it, if they can open that room. Starting a share or sending its offer is also
refused for somebody who only listens there or is timed out, and no share is set up
towards somebody staff deafened, so this path follows the relay and LiveKit.

## Saying why

- `voice-channel-admitted` gains `mutedIn` and `deafenedIn` (a list of rooms) and
  `listenOnlyReason` (`room` or `timeout`) with `listenOnlySpeakers`.
- `voice-self-restrictions` tells only the affected person's own devices in the
  room when staff change something.
- `GET /api/voice-policy/{room}/restrictions/{person}` tells staff who can open the
  room where a mute was put.
- A room the reader cannot open is never named; it reads "a voice room above this
  one".

## Screens

Voice room settings get two rows: how people come in (open, start muted, listen
only) and who may speak when it is listen-only. The first is not in a task. No
screen could make a room listen-only, so without it the second would do nothing.
Next to a person in a voice room, staff get a small menu with where a mute was put
and the mute, deafen and lift actions the server already had.

## After the independent review

An AI reviewer tried to break the finished work. It found no way for an admin to
silence the owner and no way for a muted person to be heard on the built-in relay.
It proved three faults, each repaired with a test that failed first: a mute pressed
while the app was changing rooms was undone; somebody who only listened to a
breakout room lost their place in the main room when it closed; and linking a room
missed a LiveKit device that a mute had taken off the list.

## Left as it is

- A person who is a listener because of the room's rule cannot be moved out of it
  by a move; they leave and join. The server cannot tell them from somebody who
  chose to listen.
- A mute still takes the person out of the list of the room it was put in; the app
  joins again and stays muted.
- No screen lets a person move themselves; staff drag them. Leaving a room and
  joining another by hand starts with the microphone on, as before.
- LiveKit is experimental and off by default. It is tested against the repository's
  stand-in, not a real LiveKit server.
