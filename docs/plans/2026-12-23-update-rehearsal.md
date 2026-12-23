# Rehearsal of the next update

23 December 2026. From the version that runs on the live server (`f66c6aa`) to
the newest one on the audit branch, and back. Rehearsed was `07066568`: the
audit branch at `b8c45188` and the one repair named below. The speed and the first visit were measured later the same day with `7f70d0b6`, which is the same server program with the new look (`5ebf9234`) in its web pages. The sign-up repair (`d983b193`) was merged after that and is in neither. Everything here was
done with made-up people and made-up content on a test machine. Nothing touched
the live server.

## In plain words

- **The update goes well.** Nothing was lost: no message, no file, no setting.
- **The server is closed for as long as it takes to stop it and start it again.** With 100,000 messages the new version was ready after 0.6 seconds, and as fast at its second start. Making the backup first takes longer than the update itself.
- **Make the backup right before the update.** It is the only sure way back.
- **Going back without the backup works until somebody adds a picture to an album.** After that the old version may not start any more. Going forward again always works, and then everything is back.
- **It is not slower for the people who use it.** Nothing people wait for got slower, and pictures and messages in busy rooms arrive clearly faster. One rare staff action, raising or lowering who may enter a room, takes about 2 thousandths of a second longer, for a good reason.
- One old fault was found that has nothing to do with this update: [a wrong key in `.env` is not noticed](#found). It has been repaired on the audit branch since. One step in the runbook did not work and is repaired.

## What an owner notices on the day of the update

People stay signed in and the app connects again by itself. Then some rules are
stricter than before, without anybody touching a setting. The five to know:

| What changes | Where to change it back |
|---|---|
| **AIs in a room marked "AI space" answer each other, within limits. This can cost money.** | Server Center › AI |
| Admins can no longer delete rooms or let guests in. Only you can | Admin › Channels, and Settings › Admin |
| Somebody who is timed out in one room at that moment is timed out in every community room, and cannot open a project's Assistant page either | the person's profile |
| Word filters skip what admins write | Admin › Safety |
| Deleting a private chat removes it only for the person who deletes it | no setting |

The whole list, with every row: [what changes by itself](../deployment/BACKUP_AND_RECOVERY.md#what-changes-by-itself-with-the-update-of-december-2026).

Two things more that this rehearsal saw:

- Guests who do not come back within about a minute are removed, as after every restart, also with the old version.
- Files of messages that were deleted **before** the update stay open for anyone who has their address. Only messages deleted from now on close their files.

After the update, look at Admin › Rules overview once. It lists every rule as it holds now.

## How to do it, and how to go back

1. Note the version that runs now, stop the server, and copy its data: [the stopped backup](../deployment/BACKUP_AND_RECOVERY.md#safest-supported-backup-stop-copy-start).
2. Put the new version in place and start it.
3. Sign in, open a few rooms, open a file.

| When you want to go back | What to do | What is lost |
|---|---|---|
| Nobody added a picture to an album yet | Start the old version on the same data | Nothing. The new rules and settings have no effect until you go forward again |
| Somebody did | The old version may not start any more, or it starts and hides those pictures. [Take the update back](../deployment/BACKUP_AND_RECOVERY.md#taking-back-an-update-on-the-same-machine) with the backup | Everything written since the update |
| You are not sure | Try the first. If the old version says "unknown record version 2", start the new version again (nothing is harmed) or use the backup | |

**Do not follow the old version's advice to "quarantine" something.** It would throw that picture's entry away for good.

While the old version runs on newer data, take care of three things: every
uploaded file opens for anyone who has its address, also if you had switched
that off; a DM that somebody deleted is back in their list; and people who are
not signed in can read the Reference Desk, also if you had hidden it.

## What was tried, and what came out

Three servers were filled through the doors people use (one with everything Wabi can store and every setting changed, one with no setting changed, one with 100,000 messages).
18 kinds of people then looked at everything they can open: the owner, two
admins, a moderator, members (one timed out, one with a room ban, one banned),
a guest, three bots, and somebody who is not signed in.

| What people see, compared | Answers | Differences no document announces |
|---|---|---|
| Old version, restarted twice | 40,589 | 0 |
| Updated (full) | 40,589 | 0 |
| Updated, second start (full) | 40,589 | 0 |
| Updated (plain) | 40,589 | 0 |
| Updated, second start (plain) | 40,589 | 0 |
| Updated (large) | 6,765 | 0 |
| Updated, second start (large) | 6,765 | 0 |
| Updated after a crash | 40,589 | 0 |
| Updated without the snapshot | 40,589 | 0 |
| Back at once, before anything new was used | 40,589 | 0 |
| Forward again at once, before anything new was used | 40,589 | 0 |
| Back at once, and the snapshot is missing | 40,589 | 0 |
| Forward again at once, and the snapshot is missing | 40,589 | 0 |
| Forward again after using everything new, clean stop | 41,795 | 0 |
| Back after using everything new, stopped with nobody connected | 41,795 | 0 |
| Forward again after using everything new, stopped with nobody connected | 41,795 | 0 |
| Back after using everything new, killed hard | 41,795 | 0 |
| Forward again after using everything new, killed hard | 41,795 | 0 |
| Back after using everything new except new pictures in albums | 41,795 | 0 |
| Forward again after using everything new except new pictures in albums | 41,795 | 0 |
| Back after nothing but chat, killed hard | 40,589 | 0 |
| Forward again after nothing but chat, killed hard | 40,589 | 0 |
| Restored elsewhere | 20,294 | 0 |
| Taken back in place | 20,294 | 0 |

The screens show only a part, so everything stored was compared as well: every row of the database, every upload byte for byte, every side file value by value, and the database once more after it was built again from its log. That was done 39 times, with up to 200,895 rows at once. **Nothing was lost, and nothing changed that should not.** After people had used the old version in between, exactly what they had written was new.

| Eight people were writing when the server was killed | Messages it had accepted | Still there |
|---|---|---|
| Updated after a crash | 532 | 532 |
| Back after using everything new, killed hard | 1154 | 1154 |
| Forward again after using everything new, killed hard | 1154 | 1154 |
| Back after nothing but chat, killed hard | 986 | 986 |
| Forward again after nothing but chat, killed hard | 986 | 986 |

9 times people then went on using the server: signing in, renewing a sign-in, writing, an encrypted chat, a bot, a signed-in AI app, an invite. Also asked was what must **not** work: a banned member, a timed-out member, a room ban, staff rooms, a bot in a human space, somebody else's private chat. All 20 checks passed every time.

**Would it have noticed a loss?** An independent reviewer (an AI agent) read the scripts and damaged data in ways of its own. It showed that the first version checked the update well, but going back, crashes and the restore too little, and that some rules were too wide. That was repaired. Since then 27 kinds of damage, done on purpose, are all noticed: a lost message that no screen shows, one changed bit in an upload or in the log, a wider permission, a key file that others may read. One of them was also done on the way back, and was noticed each time.

"Not announced" means: no document says that this changes. The announced ones
are listed with their documents in `scripts/update-rehearsal/announced.mjs`.

### How long the server is closed

| Server | Start of the old version | First start of the new | Second start of the new |
|---|---|---|---|
| a bit of everything, 2,000 messages | 0.06 s | 0.07 s | 0.06 s |
| 100,000 messages | 0.53 s | 0.63 s | 0.68 s |
| a bit of everything, killed hard before | 0.10 s | 0.09 s | |
| 100,000 messages, everything read again from the log (the longest it can take) | | 5.87 s | |

Stopping took less than a tenth of a second. Not counted: putting the new program or container in place, and the backup. The last update of the live server took 14 seconds in all.

### The files beside the database

The version of this rehearsal was started without each of them, one at a time. (Newer builds of the audit branch treat a missing file more strictly: see [Found](#found).)

| File that is missing | What happens |
|---|---|
| `upload_registry.json` | **Does not start**: "uploads directory is not empty but upload_registry.json is missing" |
| an uploaded file | **Does not start**: "published upload bytes are missing". One changed byte is noticed too |
| `jwt_secret` (with the key in `.env` gone as well) | **Does not start**: "Existing community is missing jwt_secret" |
| `wabidb/root_key` (likewise) | **Does not start**: "Existing database is missing its root_key" |
| `server_center.json` | Starts, without a word. **Any member can enter and read a staff room**; rules, reports and community roles are gone |
| `ai_spaces.json` | Starts, without a word. **A bot can be let into a human space again** |
| `bots.json` | Starts. No bot key works |
| `admin_policies.json` | Starts, with every rule as on a new server |
| `channel_retention.json` | Starts, without a word. **Every room falls back to 24 hours**, also one that you set to 7 days or "forever" |
| `e2ee_state.json` | Starts, without a word. The server no longer knows that a chat was encrypted, and has no keys for it |
| `ai_connections.json`, `blob_registry.json`, `bot_audit.jsonl`, `bot_post_policy.json`, `conversation_notes.json`, `field_sessions_v1.json`, `join-invites-v1.json`, `lore_roles.json`, `staff-password-resets-v1.json`, `web_push.json` | Starts. What the file holds is gone |
| `voice_policies.json` | Starts. Nothing in the answers compared here shows it; the voice rooms are open to everybody again |

So: always copy the whole data folder, never single files. From the other
version, all of them are read: the new version reads the old files, and the old
version ignores what it does not know and leaves it in place.

### Keys in `.env`

With both keys as they were: everything works. Without one of them: the server
refuses to start and says which. With **another** root key: see below.

## The speed

Both versions by turns, seven rounds, on the same machine and the same data (100,000 messages, 500 members, 300 rooms, 60 pictures), nothing else running. "Old" and "New" are the middle of the rounds; in brackets the slow end, which 19 of 20 are faster than. "Rounds" is the lowest and the highest round. Only a difference larger than the spread of the rounds is called one; "probably" means that the rounds overlap a little. "Cannot tell" means just that, not "the same".

| Milliseconds, if nothing else is said | Old | New | Rounds, old | Rounds, new | Middle | Slow end |
|---|---|---|---|---|---|---|
| start with everything, until ready | 1,259 (1,259) | 1,321 (1,321) | 1,186–1,417 | 1,259–1,353 | same |  |
| memory after the start, MB | 90.8 (90.8) | 85.9 (85.9) | 90.5–91.7 | 81.7–98.5 | same |  |
| connecting, until the first picture | 12.8 (21.1) | 13.1 (19.5) | 11.0–14.1 | 11.7–13.4 | same | cannot tell |
| room list of 300 rooms, member | 4.5 (5.9) | 4.2 (5.8) | 3.7–4.8 | 3.9–4.4 | probably better by 6 % | cannot tell |
| room list of 300 rooms, admin | 4.4 (5.4) | 4.3 (5.4) | 3.7–4.7 | 3.8–4.5 | same | same |
| loading 50 messages | 1.0 (1.2) | 1.0 (1.2) | 0.9–1.1 | 0.9–1.0 | same | same |
| opening a room | 1.0 (1.2) | 1.0 (1.2) | 0.9–1.1 | 1.0–1.1 | same | same |
| 20 members, one writer: message appears | 3.2 (36.2) | 2.8 (4.0) | 2.9–13.6 | 2.4–3.0 | probably better by 12 % | probably better by 89 % |
| 20 members, eight writers: message appears | 13.8 (52.1) | 17.1 (28.7) | 6.1–23.5 | 15.5–18.9 | cannot tell | better by 45 % |
| 20 members, eight writers: messages a second | 200 (200) | 443 (443) | 191–223 | 405–490 | better by 121 % |  |
| 500 members, one writer: message appears | 16.5 (26.8) | 9.0 (18.4) | 9.0–20.8 | 7.3–11.3 | probably better by 45 % | probably better by 31 % |
| 500 members, eight writers: message appears | 34.7 (66.8) | 28.4 (53.6) | 30.0–36.4 | 24.0–34.0 | probably better by 18 % | probably better by 20 % |
| 500 members, eight writers: messages a second | 162 (162) | 221 (221) | 152–176 | 206–252 | better by 37 % |  |
| one picture, plain address | 22.4 (45.7) | 1.2 (1.6) | 3.9–28.5 | 1.0–1.3 | probably better by 95 % | better by 96 % |
| one picture, signed link (old: plain address) | 22.4 (45.7) | 1.2 (1.7) | 4.3–25.3 | 1.1–1.2 | better by 95 % | better by 96 % |
| a gallery of 60 pictures | 281 (360) | 24.2 (49.6) | 276–285 | 21.8–27.1 | better by 91 % | better by 86 % |
| 200 connected: a role changes | 27.7 (49.8) | 10.2 (13.2) | 9.0–44.0 | 9.5–11.4 | probably better by 63 % | better by 74 % |
| 200 connected: a room gate is raised or lowered | 8.8 (12.9) | 10.6 (14.5) | 8.2–9.2 | 9.9–10.9 | **slower** by 20 % | cannot tell |
| 200 connected: somebody is banned | 6.3 (7.5) | 4.8 (7.2) | 5.9–7.0 | 3.9–5.3 | better by 24 % | cannot tell |
| 200 connected: a ban is lifted | 42.5 (46.2) | 4.9 (6.5) | 41.3–43.3 | 4.3–6.2 | better by 89 % | better by 86 % |
| 200 connected: message appears while roles and gates change | 7.8 (18.9) | 7.0 (17.6) | 6.3–21.3 | 6.4–7.8 | cannot tell | cannot tell |
| making links for 60 pictures | not there | 2.4 (3.2) |  | 2.2–2.8 | new |  |
| new only: Rules overview | not there | 4.1 (5.8) |  | 3.5–4.3 | new |  |
| new only: room list of My AI, 300 rooms | not there | 10.9 (12.7) |  | 10.0–11.3 | new |  |
| new only: an AI answers an AI, until a person sees it | not there | 5.1 (6.5) |  | 4.8–5.6 | new |  |

**What got slower, and why.** Changing who may enter a room, with 200 people connected: 8.8 before, 10.6 now. The old version told everybody that something about this room had changed. The new one first looks up who could see the room before and who can see it now, and tells only them, so nobody learns of a staff room they cannot see. With nobody connected both versions take the same time (2.6), and the difference grows with the number of people (400 connected: 12.9 and 15.6). In samples of the running program, 17 of 38 were in exactly these two steps, which the old version does not have. This is the rule working as meant, so nothing was changed.

**What got faster.** Pictures, and busy rooms. For one picture and for eight people writing at once it was shown that the `TCP_NODELAY` repair below makes the difference; for the other rows that is likely, not proven.

**Memory.** Ten minutes of use, one run for each version, so read it as a rough size: the old one went from 104 to 183 MB while 46,739 messages were written, the new one from 94 to 201 MB while 87,196 were written. The new one wrote more because each message was answered sooner. Counted for each message it grew less.

### The first visit in a browser

An empty browser on a slowed line (4 megabits a second, 80 ms there and back).

| What | Old | New | Rounds, old | Rounds, new | Middle |
|---|---|---|---|---|---|
| sign-in page: ms until one can type | 2,944 | 2,955 | 2,937–2,974 | 2,942–2,974 | same |
| sign-in page: files until then | 124 | 145 | 124–124 | 142–145 | 17 % more |
| sign-in page: kB until then | 965 | 817 | 965–965 | 763–817 | 15 % less |
| sign-in page: files in all | 124 | 145 | 124–124 | 145–145 | 17 % more |
| sign-in page: kB in all | 965 | 817 | 965–965 | 817–817 | 15 % less |
| signed in, message field: ms until one can type | 7,477 | 7,478 | 7,475–7,492 | 7,466–7,490 | same |
| signed in, message field: files until then | 316 | 339 | 316–317 | 338–341 | 7 % more |
| signed in, message field: kB until then | 1,806 | 1,523 | 1,806–1,807 | 1,523–1,524 | 16 % less |
| signed in, message field: files in all | 369 | 353 | 369–369 | 353–353 | 4 % less |
| signed in, message field: kB in all | 2,436 | 1,620 | 2,436–2,436 | 1,620–1,620 | 34 % less |

As fast as before, and about a third less to load in all. The number of files changed a little in both directions.

Both programs were built with the `xlsx` package from npm (0.18.5) in place of the pinned one, because this test machine could not reach its address. It is the same for both, so the comparison holds, but the kilobytes of a real build can differ slightly.

## Found

**A wrong root key is not noticed (both versions, so not caused by the update).** Everything Wabi stores is locked with one key. It is in the file `wabidb/root_key` in the data folder, or in the line `WABIDB_ROOT_KEY` in `.env`. The line in `.env` wins.

What happens when that line suddenly holds another key, tried with both versions and made-up data:

| Step | What one sees |
|---|---|
| Start with another key | The server starts. All old messages are there. No warning. |
| People write | Works. The new writing is locked with the new key. |
| Put the right key back | The server starts, everything is there. |
| Later the server has to rebuild its data (its snapshot file is missing or damaged) | **It does not start, with neither key.** "not all indexed events could be recovered" |

So nothing is lost at once, but the way to recover is gone, and nobody is told. It can happen by adding `WABIDB_ROOT_KEY` to the `.env` of a server that already runs with its own key file, or by starting it with the `.env` of another server.

**What to do:** never add or change `WABIDB_ROOT_KEY` on a server that already has data. If the line was never there, leave it out.

**Not repaired here, but since then on the audit branch:** a server started with a wrong key refuses to start and says why ([the wrong root key](../deployment/BACKUP_AND_RECOVERY.md#the-wrong-root-key)). A server that went through a change of key long ago still starts, with a warning. That repair came after this rehearsal and was not part of it; it has tests of its own. The live version does not have it, so keep to the sentence above.

**Smaller things, in both versions, not repaired in this rehearsal:**

- In a community room people can see only the last 100 messages. Older ones are stored and safe, but no screen reaches them. In DMs and groups one can page back to the beginning. Repaired on the audit branch since, and not part of this rehearsal.
- When somebody is connected at the stop, the server does not write its last snapshot. Nothing is lost (it reads its log again at the next start), but it is why the old version may refuse to start after an ordinary stop. Repaired on the audit branch since, and not part of this rehearsal: the snapshot is written at every ordinary stop, and a request that never ends holds it for four seconds at most.
- A missing side file is not told (the table above), and three of them open something. Repaired on the audit branch since, and not part of this rehearsal: a file that was there and is gone opens nothing it had closed ([a file that is gone](../deployment/BACKUP_AND_RECOVERY.md#a-damaged-small-file)).

**Repaired:**

- The server held the second part of small answers back until the first was confirmed (`TCP_NODELAY` was off). Both versions did. Found by the speed check, proven by switching it off for the same program, repaired in one place with a test. With the same program and only this changed: a picture's slow end went from 45.8 to 1.8 ms, and eight people writing at once got 406 instead of 192 messages a second through.
- Ten people an hour can sign up from one address, and five guests can come in. Behind a proxy or tunnel the server counted everybody as one address, also when `WABI_TRUSTED_PROXIES` was set, so these were the limits for the whole community. This rehearsal saw it for sign-ups; the audit branch repaired both (`d983b193`, with a test). Each visitor is counted alone now, **if the proxy is named in `WABI_TRUSTED_PROXIES`**. Without that line everybody behind the proxy still shares one count. The repair came after the rehearsal; I only read its code and did not try it again.
- The restore example in the runbook copied the data but not the uploads folder, although its own backup example had saved it. Followed word for word, the server did not start. It brings the uploads, `.env`, `wabi.config` and `plugins` back now.
- The runbook had no steps for the usual case, taking an update back on the same machine. It has them now, and the rehearsal runs them.
- The runbook said that the old version starts after a clean stop when an album has new pictures. It often does not, because the last snapshot is written only when nobody is connected. Corrected.
- Two places in the runbook that said "not rehearsed with an older binary" have been rehearsed now and say so.

## What was not tried

- Real data, the live server, Docker, Podman, Windows, a real phone, the desktop app.
- A real AI account, a real push message, a real call between two networks, Lore (it is not built into the default server).
- What people see on their screens. The comparison is of what the server answers; the browser was used only for the first visit.
- `fsync` and power loss. "Killed hard" means the program was killed, not the machine.
- Groups and DMs with thousands of messages, and a server with more than 500 members.
- Damaged side files, and what an attacker could do with the update: [the review of the whole branch](2026-12-23-whole-branch-review.md) did that.

## Doing it again

`scripts/update-rehearsal/README.md`. Before the next update, one run takes about a quarter of an hour.
