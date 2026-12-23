# Rehearsal of the next update

23 December 2026. From the version that runs on the live server (`f66c6aa`) to
the newest one on the audit branch, and back. Rehearsed was `07066568`: the
audit branch at `b8c45188` and the one repair named below. @@VERSION@@ Everything here was
done with made-up people and made-up content on a test machine. Nothing touched
the live server.

## In plain words

- **The update goes well.** Nothing was lost: no message, no file, no setting.
- **The server is closed for as long as it takes to stop it and start it again.** @@CLOSED@@ Making the backup first takes longer than the update itself.
- **Make the backup right before the update.** It is the only sure way back.
- **Going back without the backup works until somebody adds a picture to an album.** After that the old version does not start any more. Going forward again always works, and then everything is back.
- **It is not slower.** @@SPEED@@
- One old fault was found that has nothing to do with this update: [a wrong key in `.env` is not noticed](#found). One step in the runbook did not work and is repaired.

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
| Somebody did | [Take the update back](../deployment/BACKUP_AND_RECOVERY.md#taking-back-an-update-on-the-same-machine) with the backup | Everything written since the update |
| You are not sure | Try the first. If the old version says "unknown record version 2", start the new version again (nothing is harmed) or use the backup | |

**Do not follow the old version's advice to "quarantine" something.** It would throw that picture's entry away for good.

While the old version runs on newer data, take care of three things: every
uploaded file opens for anyone who has its address, also if you had switched
that off; a DM that somebody deleted is back in their list; and people who are
not signed in can read the Reference Desk, also if you had hidden it.

## What was tried, and what came out

Three servers were filled through the doors people use (@@FILLED@@).
18 kinds of people then looked at everything they can open: the owner, two
admins, a moderator, members (one timed out, one with a room ban, one banned),
a guest, three bots, and somebody who is not signed in.

@@TABLE@@

"Not announced" means: no document says that this changes. The announced ones
are listed with their documents in `scripts/update-rehearsal/announced.mjs`.

### How long the server is closed

@@CLOSEDTABLE@@

### The files beside the database

The new version was started without each of them, one at a time.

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

@@SPEEDTEXT@@

@@SPEEDTABLE@@

@@MEMORY@@

### The first visit in a browser

An empty browser on a slowed line (4 megabits a second, 80 ms there and back).

@@FIRST@@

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

**Until it is repaired:** never add or change `WABIDB_ROOT_KEY` on a server that already has data. If the line was never there, leave it out.

**A repair to consider (not built, because it changes when a server may start):** at the start, try the key on the newest, a middle and the first stored entry. When it opens none of them, refuse to start and say that this is not the key of this data. When it opens at least one, start as today, so that a server which already went through a change of key keeps working, and say so in the log.

**Smaller things, in both versions, not repaired:**

- In a community room people can see only the last 100 messages. Older ones are stored and safe, but no screen reaches them. In DMs and groups one can page back to the beginning.
- Ten people an hour can sign up from one address, and five guests an hour can come in. Behind a proxy or tunnel the server counts everybody as one address there, also when `WABI_TRUSTED_PROXIES` is set, so these are the limits for the whole community. (Seen for sign-ups; for guests read from the code.) The place: `api/auth.rs` in `core/crates/wabi-server/src`, the limiters `registration_rate_limiter` and the guest one take their key from `state.tailcat.rate_limit_key(&headers, &peer)` (`core/addons/tailcat/backend/src/lib.rs`), which knows the address of the connection and private access, but not `TrustedProxyConfig::client_ip` in `rate_limit.rs`, which every other limit uses.
- When somebody is connected at the stop, the server does not write its last snapshot. Nothing is lost (it reads its log again at the next start), but it is why the old version may refuse to start after an ordinary stop.
- A missing side file is not told (the table above), and three of them open something. A start that finds the database but not the file could say so in the log. Not built.

**Repaired:**

- The server held the second part of small answers back until the first was confirmed (`TCP_NODELAY` was off). Both versions did. Found by the speed check, proven by switching it off for the same program, repaired in one place with a test. @@NODELAY@@
- The restore example in the runbook copied the data but not the uploads folder, although its own backup example had saved it. Followed word for word, the server did not start. It brings the uploads, `.env`, `wabi.config` and `plugins` back now.
- The runbook had no steps for the usual case, taking an update back on the same machine. It has them now, and the rehearsal runs them.
- The runbook said that the old version starts after a clean stop when an album has new pictures. It usually does not. Corrected.
- Two places in the runbook that said "not rehearsed with an older binary" have been rehearsed now and say so.

## What was not tried

- Real data, the live server, Docker, Podman, Windows, a real phone, the desktop app.
- A real AI account, a real push message, a real call between two networks, Lore (it is not built into the default server).
- What people see on their screens. The comparison is of what the server answers; the browser was used only for the first visit.
- `fsync` and power loss. "Killed hard" means the program was killed, not the machine.
- Groups and DMs with thousands of messages, and a server with more than 500 members.
- Damaged side files, and what an attacker could do with the update: another chat (`claude/whole-review`) looks at that.

## Doing it again

`scripts/update-rehearsal/README.md`. Before the next update, one run takes about a quarter of an hour.
