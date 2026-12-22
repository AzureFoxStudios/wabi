# Mutes, timeouts, word filters and admins

Status: design, written before the code. Branch `claude/mutes-and-timeouts` only.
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

All sites ask this one function. The mute has one function too (`muted_here`); the owner
is never stopped from writing by one.

## The refusal

`AppError::Restricted { code, message, until }`: status 403, `type` stays `Forbidden`, and
the body gains `code` (`timed_out` or `muted`) and `until` (null = no end time). Socket
errors carry the same three. The server's sentence names the end in UTC and how long that
is from now, so it reads right in any time zone; the app shows local time.

Where the server checks **another** account (the bot or the person behind a Project run),
the caller gets a neutral sentence that does not say who is restricted.

## V1: out of the voice room

`socketio::remove_timed_out_from_voice(state, person)`, called after a timeout line is
saved (a report, or a safety rule in a community channel):

1. **Wait for joins already past the check.** Joining, the relay and the LiveKit token all
   ask about the timeout while they hold the room's publication gate. The gates are a
   fixed set of 64: take and release each once. Everything admitted before the timeout is
   then finished; everything later sees it.
2. **Take the person off every room in one step**, under the roster lock: all their
   devices, listeners too. A staff move or a closing breakout also changes the list under
   that lock, so a person half-way through a move is found either in the old room or in
   the new one; a later move finds nobody. The admission and the person's own mute state
   go as well, for every voice room (a staff mute can have taken them off the list while
   the admission stayed).
3. **Leave the relay rooms**, forget the cached sound headers, cancel pending joins: the
   helpers a kick and a ban use.
4. **LiveKit**: one `kick` job for all open rooms of this server, through
   `livekit_removal`. A kick, not a ban: a ban is remembered on the node for an hour and
   needs a release, and a timeout ends by itself. The token route refuses a timed-out
   person, so the only way back is a new admission after the timeout.
5. **Tell**: the person's devices get `voice-self-kicked` with `reason: "timeout"` and
   `until`; the others get what a kick sends, and `screen-share-stopped`.

The caller may hold the retention lock and a membership reader (a safety rule does). It
must not hold a publication gate or the roster lock. That is the rule the channel ban on
the same line of code already follows.

While timed out: `voice-channel-join`, `voice-channel-subscribe`, a move, `join-wabidb-call`
for a voice room, the LiveKit token and sending or receiving a relay packet are refused.
`timeout_listener` and `listenOnlyReason: "timeout"` go away, because nobody listens
through a timeout any more. Lifting or expiry does nothing by itself.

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
