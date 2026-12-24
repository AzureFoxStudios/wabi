# Mutes, timeouts, word filters and admins

Status: built, on the audit branch `claude/bold-pasteur-gfch5s` only (not in `main`, not live). The design was written before
the code and checked by a second reader.
Built on `claude/mutes-and-timeouts`, merged on 22 December.
Owner's answers: 13, 15, 16, the fifth reply (2), D3 and V1 in
`2026-12-12-authorization-build-decisions.md`. Task records: `q13-`, `q15-`, `q16-`,
`f2-` and `d3-` in `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`.

## What a person will notice

1. **Mute** = one channel. A muted person writes nothing there (chat, files, wiki, boards,
   games, votes, galleries, Lore) and still reads and listens.
2. **Timeout** = every community channel. A timed-out person reads everywhere and writes
   nowhere. They are taken out of voice rooms and cannot come in, not even to listen.
   When it ends they may join again; nobody is put back. DMs, groups and their calls are
   not touched.
3. They are told why and until when.
4. Ending a timeout ends all of that person's community timeouts at once, from a report or
   from their profile.
5. With "Admins can act on other admins" on, an admin can also time out or channel-ban
   another admin from a report. What the owner put on an admin, or what has no record of
   who put it there, only the owner ends.
6. The owner chooses whether safety rules skip admins, only block their message, or apply
   in full. Nothing saved: skip.

## Reading a timeout

Nothing stored changes: one line `channel_timeout|<channel>:<person>|reason|expiry`.
`channel_access::active_timeout(state, channel, person)` answers for one channel:

- the owner is never timed out (asked first, so a damaged file cannot lock them out);
- a line on this very channel counts;
- in a DM or group nothing else counts;
- in a community channel every other line of the person counts, unless its channel is a DM
  or group. A deleted community channel counts until the line expires;
- a channel that cannot be read is an error, and every caller refuses.

The answer is the line that ends last. `BlacklistManager` keeps an index from person to
lines under the same lock as the lines, rebuilt with every change of them. Somebody with
no timeout costs one map lookup and no channel read, so the planned cache of channel kinds
is not needed.

All sites ask this one function. The mute has one function too (`mute_stops_writing`); the owner
is never stopped from writing by one.

## The refusal

`AppError::Restricted { code, message, until }`: status 403, `type` stays `Forbidden`, and
the body gains `code` (`timed_out` or `muted`) and `until` (null = no end time). Socket
errors carry the same three. The server's sentence names the end in UTC and how long that
is from now, so it reads right in any time zone; the app shows local time.

Where the server checks **another** account (the bot or the person behind a Project run),
the caller gets a neutral sentence that does not say who is restricted.

## V1: out of the voice room

Checked by a second reader before building; what they found is worked in below.

`socketio::remove_timed_out_from_voice(state, person)`, called after a timeout line is
saved (a report, or a safety rule in a community channel):

1. **Wait for joins already past the check.** Joining, the relay and the LiveKit token all
   ask about the timeout while they hold the room's publication gate. The gates are a
   fixed set of 64: take and release each once. Everything admitted before the timeout is
   then finished; everything later sees it. Then ask again whether the timeout still
   holds: it may have been lifted while waiting.
2. **Take the person off every voice room in one step**, under the roster lock: all their
   devices, listeners too. A staff move or a closing breakout changes the list under that
   same lock, so a person half-way through a move is found in the old room or in the new
   one; a later move finds nobody. The admission and the person's own mute state go as
   well, for every voice room (a staff mute can have taken them off the list while the
   admission stayed).
3. **Leave the relay rooms** of voice rooms, forget the cached sound headers, cancel
   pending joins, withdraw a recording badge: the helpers a ban uses.
4. **LiveKit**: one `kick` job for all open rooms of this server, through
   `livekit_removal`, with the cut-off taken after step 1. A kick and not a ban: a ban
   needs a release, and a timeout ends by itself. The node watches a kick for one hour and
   LiveKit renews the token of a connected device, so while a timeout lasts the job is
   queued again every 30 minutes, and once when the server starts.
5. **Tell**: the person's devices get `voice-self-kicked` with `reason: "timeout"` and
   `until`, without `userId` (an older app would say that a moderator did it); the others
   get what a ban sends, and `screen-share-stopped`.
6. **The stored call list** (`/api/calls`): the person is marked as having left the call
   of each voice room.

**Never under the retention lock.** Saving a board takes a gate and then the retention
lock. A safety rule fires while the message holds the retention lock, so waiting for gates
there could block both for ever. A safety rule therefore starts the removal as its own
task, which holds nothing. The relay refuses the person from the moment the line is saved.
(The channel ban on the next line of code waits for one gate under that lock and has the
same weakness for a board in a DM or group; it gets the same treatment.)

While timed out: `voice-channel-join`, `voice-channel-subscribe`, a move, `join-wabidb-call`
for a voice room, the LiveKit token, sending or receiving a relay packet, and creating,
joining or signalling a stored call of a voice room are refused. `timeout_listener` goes
away, because nobody listens through a timeout any more. The app keeps reading
`listenOnlyReason: "timeout"` for older servers. Lifting or expiry does nothing by itself.

Not touched: group calls (`group_call_sessions`), direct calls, their relay rooms, and a
timeout line on a DM or group.

## Placing and lifting

- One lock for all case actions and lifts (`CASE_ACTION_GATE`): "who placed it" cannot
  change between the check and the write.
- The placer comes from the case history: the newest matching action for that channel and
  person, applied, with the same expiry. Anything else has no recorded placer. A safety
  rule never has one.
- A lift is all or nothing: one saved step (`remove_channel_timeouts`), and one refused
  line refuses all.
- `GET /server-center/members/{id}/timeouts` and `POST …/lift` share the refusals of the
  report route. The answers name no channel and no rule.

**Whom rule 3 covers.** "Only the owner lifts what the owner placed" is the owner's answer
about restrictions on an *admin* (answers 15 and 18). For a member, D3 (a) says staff above
them end any timeout, word-filter ones included, and those never have a placer. So the
check runs for admins on admins, as the records say.

## Safety rules and admins

Key `safety_rules_for_admins` in `admin_policies.json`: `{"mode","changedBy","changedAt"}`.
Missing file or key: `skip`. Unreadable, malformed or unknown: `block`. Only the owner
changes it, without a password prompt. An admin's edit of somebody else's message is
always at least blocked. Moderators, members and bots are unchanged. An older version
ignores the key and applies every rule to admins again.

## Choices made without asking

- Taking back stays allowed while restricted: deleting one's own chat message and removing
  one's own reaction. Neither puts anything in the channel.
- Staff actions that are not posts (deleting others' messages, channel settings) do not
  look at a timeout, as before. A pin does.
- A file tagged with a channel through `/api/blobs/upload` counts as a write there.
- Muting oneself as the owner still silences the owner's microphone, not their posts.

## What the independent review found

A reviewer who had not written the code tried to break it. Repaired, each with a test in
`tests/mutes_timeouts_attacks_contract.rs`:

- Saving a board in a DM or group while messages were sent could stop the whole server:
  a send took the retention lock and then a room's gate, a board save the other way
  round. This was older than this branch. **Everybody now takes the retention lock
  before a gate.** Where this plan says "a gate and then the retention lock", it
  describes the old order. A safety rule still starts the removal as its own task: the
  message that sets it off holds the retention lock, and the removal waits for every gate.
- Messages queued behind the one that got its sender timed out were still stored. Sends,
  edits and bot posts ask again after each wait.
- A one-minute safety rule could replace a seven-day timeout, the owner's included.
- Somebody who became the owner stayed banned or muted by what an admin had placed.
- Unread rules were named before the timeout; a timed-out person still showed as typing
  and could move a presentation's pointer; the neutral sentence about another account
  stood only for a mute or timeout, which gave it away.

Not changed: after the ownership moves, an admin can lift what the previous owner placed
on another admin. The rank rules of December say so (rule 3 of the adjudication plan).
