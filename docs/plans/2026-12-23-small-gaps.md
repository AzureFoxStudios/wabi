# Small gaps, closed one by one

Status: built on `claude/small-gaps` and merged into the audit branch
(`claude/bold-pasteur-gfch5s`) on 23 December 2026: not in `main`, not live. Built by an
AI agent; an AI reviewer tried to break it (last sections), and another read it before
merging. No person has reviewed it.

Earlier work had noticed ten things while doing something else. Nobody had proven them.
For each one a test or a small script came first, on the code as it was.

| | Claim | True? | What a person notices |
|---|---|---|---|
| 1 | A stolen AI sign-in goes on after a used token was refused | Yes | At most: an AI app asks to press Allow again |
| 2 | A bot uploads and calls in a private chat while its switch is off | Yes | The bot is refused; the switch's text says so |
| 3 | A guest makes Lore repos, branches, locks and links with the switch off | Yes, seven routes | A guest gets "Guests cannot change Lore files" |
| 4 | A bot opens a live connection as a person | Its own keys never did; a signed token for its account did | Nothing |
| 5 | Call answers tell whether an account number exists | Yes. Whether two others have a call: no | Nothing |
| 6 | The record of a direct call outlives its DM | Yes | Nothing on screen; no app screen shows it |
| 7a | A start on a busy port harms the operator's control socket | No, repaired before | Nothing |
| 7b | A new server killed in its first upload does not start again | Yes | It starts |
| 7c | Settings files are written straight over the old ones | Yes, four of them | Nothing, unless the power fails |
| 8 | Nothing tells the owner that the private access key file is damaged | No: the page did. The log said it badly | One clear error line in the log |
| 9 | Four test files give up a port and want it back | Two do, two do not | Nothing; tests stop failing by chance |
| 10 | `Caddyfile.example` lacks a permission the app needs | Yes, `'wasm-unsafe-eval'` | Sound in calls that go through the server, for who uses that file |

## 1. Used tokens of AI apps

An AI app gets a refresh token that works once; using it gives the next one. Somebody who
stole the tokens and renewed first could stay, because the refusal of the used token
changed nothing.

- A used token that comes back ends that one sign-in, for both. The member's other
  sign-ins go on. This is the usual rule (RFC 6819, 5.2.2.3).
- The latest used token is only refused for 60 seconds. An app whose answer got lost on a
  bad network asks again, and nobody is signed out for it. The app is not given the
  answer again: only hashes are kept, and handing out a second pair would give a thief
  one too.
- Such a repeat is noted. If the same member then signs in again to the same connection
  within a day, the old sign-in ends, so a thief who was faster does not stay behind it.
- An app that signs out with a used token ends the sign-in at once.
- The answer is always the same `invalid_grant`. The server log names the member's number
  and the bot's, never a token.

**How used tokens are known without keeping them.** Every token after the first is
`<first token>.<new part>`. One hash per sign-in is enough to recognise all used ones,
also after a thousand renewals. A sign-in from before this change needs nothing: its
present token counts as the first.

**The file.** `ai_connections.json` keeps its shape. What is remembered
stands in a row that looks like a sign-in of a connection that cannot exist (`used:<id>`).
A new field would have kept the version before from starting. That version starts with the
file, never finds the row and drops it when it expires.

Tests: `a_used_refresh_token_ends_the_sign_in_it_came_from` (over HTTP) and five tests in
`ai_connections.rs`, with restarts and both file directions. The reviewer also ran the
previous version's own code on a new file and this version on what that wrote: the sign-in
went on both ways.

What stays: two copies of one app that share a token file can end each other's sign-in
when one of them uses an old token after more than a minute. Then Allow is pressed again.
The same can happen to an app that once sent one renewal twice at the same moment, when its
member adds a second device within a day: the first is signed out. Nothing in the protocol
tells that from a theft. A token that was used before this change is not recognised later.

## 2. Bots in private chats

The switch covers uploading (asked at the start and again at the end), and starting,
joining, ending and signalling in a call, in a group and with one person. A bot can put no file
into a chat message, and has no sound or picture in a call, so nothing it was asked for
stops working. Leaving a call stays open. People and community rooms are not asked. An
upload that is being finished at the moment the switch is turned off may still arrive;
nobody sees such a file.

What stays, as before: a bot can upload a file that belongs to no room, as it can for a
community room, and could write its address in an answer when it is called.

## 3. Guests and Lore

These ask the switch first now: new repository, new branch, take a file lock, release a
file lock, repository settings, link a chat room to a repository, remove that link.
Refreshing the copy of an outside repository stays open to a guest whose role allows it:
it changes nothing the repository holds. The Lore page may still show a guest a button
that is then refused.

## 4. Keys and the live connection

| Key | Before | Now |
|---|---|---|
| A person's or guest's access token, also one from before kinds were written in it | opens | opens |
| None, or signed by somebody else | refused | refused |
| A refresh token, a proof of the password, a token of another kind | refused | refused |
| A bot key, alone or as `Bot …` | refused, not a signed token | the same |
| An AI app's access or refresh token | refused, not a signed token | the same |
| A signed access token for a bot's account | **opened** | refused |
| The old sign-in of an account that was made a bot later | **opened** | refused; an open connection ends at its next action |

Refusing a bot key by its shape is sound: only the server's own secret makes a token that
passes. HTTP and the socket for the state of calls refused all of these already. No normal
way was found to get a signed token for a bot that was made as a bot.

Two test files about room news (`room_news_contract`, `room_news_attacks_contract`), one
about Lore role news and one test in `channel_access_contract` had connected bot accounts with such signed tokens. They now say that
the bot and the AI account are turned away, which is more than what they checked before
(that these hear less than people).

## 5. Call session routes

- Sending into a call to somebody who is not in it had three answers (403 in the chat, 404
  outside it, 401 no such account). It has one, 403.
- Starting a direct call to a missing or switched-off account answered 401, which the app
  reads as "sign in again". It answers 404 now, like a call that is not there.
- A guest gets that 404 also for a person it may not know about, unless that person is
  calling the guest.

A registered member can still tell a missing account from an existing one by starting a
direct call: one is refused, the other works. Members see the list of members anyway.

## 6. The record of a direct call

The app never says that a call is over; it only leaves. So the rule asks whether the two are
in a call, or one rings the other, right now. If not, the record, who took part and what was
sent are not shown once the reader deleted the DM, or it was erased, or when there is none.
Also during a call the reader gets nothing that was sent before they deleted the DM. When
nobody is in the old record any more, the next call gets its own, with its own beginning.
A record that nobody ended is closed when the DM is erased. A running call goes on. The
row stays in the database until the next call of the two replaces it; nothing in the
stored format changed.

What stays: if somebody's app was closed without leaving, the old record is used again for
the next call, and its old beginning can be read while that call runs. Leaving an old call
answers "ok" to one of its two people, which tells them only that they once called.

## 7. Stopping and starting

**(a)** The only control socket in the repository belongs to the Project gateway
(`helpers/wabi-project` and its Node twin). Both take the port first since
22 December, and the Rust one removes only its own socket. Five tests of the Node gateway
pass; the limit that stays is written in
[its page](../testing/PROJECT_PLUGIN_NATIVE_SIGNIN_2026-12-18.md). The server's operator
door is a port, opened before anything is written.

**(b)** `upload_registry.json` is saved before the first upload writes a byte. A missing
registry beside files, half a registry, an empty file, `null` and `[]` still stop the
start. A server that is stuck already is not helped by this: move the unfinished files out
of `uploads/.tmp` by hand, only on a new server without other uploads.

**(c)** Looked at: every place in the server that writes a file. Written over the old
file: `addons.json`, `media_nodes.json`, `media_rooms.json`, `blob_registry.json`.
They now share `sidecar_store::write_whole`: beside the old file, flushed, renamed, mode
0600. `volunteer_boosters.json` was renamed but not flushed or private, and uses it too.
All five were in `instance_sidecars.rs` already. A failed save of the media room and blob
lists was silent and is an error line now.

Not changed here (repaired in [the second round](2026-12-23-small-gaps-2.md)): the sync tool on a person's own computer writes its log-in file and the link
file of a folder over the old ones (`crates/wabi-sync/src/config.rs`); half a file there
means linking or logging in again. The desktop app's one-word files fall back to their
default.

Seen, not repaired here (repaired in [the second round](2026-12-23-small-gaps-2.md)): a damaged `addons.json` counts as an empty one, so an add-on that was
switched off could come on again. It can no longer be damaged by a stop, but by a disk
error or a hand it can. Damaged `media_rooms.json`, `media_nodes.json` and
`blob_registry.json` count as empty too, without a word, and the next save replaces them.
That opens nothing: the rooms, helpers and files in them are then unknown.

## 8. A damaged private access key file

The private access page in Server Center already showed it, in three languages. The log
had a warning at every connection, and it said that the owner's devices stay on, which is
not so after a start with the damaged file. It is one error line now, until the file reads
well again, with what to do and without a key.

## 9. Ports in tests

Each test program ran in its own network with 200 free ports, beside a program that keeps
about 120 of them and changes them all the time.

| Test program | Before | After |
|---|---|---|
| `recovery_node_contract` | 1 of 10 passed | 10 of 10 |
| `operator_door_contract` (one test) | 12 of 20 passed | 20 of 20 |
| `runtime_contract` | 3 of 3 passed: it hands over sockets that listen, and never lets go | not changed |
| `recovery_peer_operator_contract` | lets go of one port that nobody asks for again | not changed |

The last one fails here for another reason, before and after: one of its tests must not
run as root.

## 10. `Caddyfile.example`

The app was built and opened in Chromium with the file's own policy line, three times.

| | as it was | `'wasm-unsafe-eval'` | `'unsafe-eval'` |
|---|---|---|---|
| The app's first screen | opens | opens | opens |
| Unpacking and packing call sound | refused | works | works |
| The viewer for STEP and IGES drawings | refused | refused | works |

The file has `'wasm-unsafe-eval'` now and says how to allow the drawings.
(Later on 23 December: the drawings need no wider permission any more, see
[code from Wabi only](2026-12-23-code-from-wabi-only.md).)
`Caddyfile.proxy` and the tunnel files were not touched; they have `'unsafe-eval'`. The
note that the app stays on "Starting Wabi" without it could not be shown on today's app.
Not tried: a real Caddy, a whole call through it, a signed-in session, other browsers.
The spreadsheet library in that build was an older version, because its download address is
closed in the sandbox. The desktop app's own policy is as narrow as the new line, so STEP
and IGES drawings probably do not open there; that was not tried.

## The independent review

An AI reviewer that had not seen the work tried to break it, mostly with tests of its own.
It proved and this repaired:

- A guest could not answer a call from a member it shares no room with. New with this work.
- The record of a direct call stayed readable when the DM was erased during the call, when
  there was no DM, and through what had been sent in the call.
- Signing out with a used token left a thief signed in.
- A bot could end a call it had opened while it was allowed.
- Saving the media room and file lists could hold up other work on a slow disk (read, not run).
- One wrong sentence in the security model, and limits this page did not name.

It found no way for a guest around the Lore switch, none for a bot to a live connection, no
damaged registry taken for an empty one, and no reversed order of locks. The repairs were
checked by tests, not by a second review. It did not run a browser, a real Caddy or the port
measurements.

## The last full run

All Rust tests of the workspace, after the repairs and with the newest
`claude/bold-pasteur-gfch5s` merged in: 3656 passed, 15 failed. 13 are the known failures of
this sandbox (no IPv6, root user, no embedded app). One was the test about bots in the list of
members, which connected a bot; it was corrected afterwards and passes. One,
`connect_handler_rechecks_a_socket_revoked_between_authorisation_and_insertion`, failed once in
the busy run and then passed 222 runs in a row, 192 of them eight at a time. From reading,
it is a race in the test between two steps this work did not touch; the older code was not
run as often to compare. (Found in [the second round](2026-12-23-small-gaps-2.md#10-a-connection-that-outlives-its-sign-in): two copies of the
socket code in the test program. A real gap stood beside it.) The Lore tests with their feature: only the 5 known library failures.
