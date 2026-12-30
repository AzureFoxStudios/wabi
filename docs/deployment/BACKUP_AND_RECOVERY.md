# Backup and Recovery

**Status:** canonical conservative runbook for the current single-Authority deployment.  
**Updated:** 2026-12-23

This document intentionally describes the boring recovery path that can be reasoned about today. It does **not** treat experimental WabiDB replication or warm-standby endpoints as backups.

The [instance recovery inventory](../architecture/INSTANCE_RECOVERY_INVENTORY.md) maps known Authority state, external paths, and the consistency work required before a live standby exporter can be trusted.

## Lost password of the owner

In `main` since 24 December 2026.

**Before it happens:** open Admin › People, "Your recovery codes", and press "Make recovery codes" (it asks for your password). You get five codes, shown only once. Print them or put the file on a USB stick, away from the computer you use Wabi on. Whoever has one can take over the server. Making new codes ends all older ones, so do that when a sheet is lost or was seen by somebody else. The page shows how many are unused.

**With a code:** on the sign-in page choose "I run this server and lost my password", type one code and a new password, then sign in. That code is used up, you are the owner, and everybody has to sign in again. Messages and settings stay. Changing your password in the usual way does not end the codes; giving the server to somebody else does. If somebody else knew your password, change it and then make new codes, because they may have made some.

Without the web app, on any computer (this puts the code and password in the shell's history):

```bash
curl -X POST -H 'content-type: application/json' \
  -d '{"code":"<one code>","newPassword":"<new password>"}' https://<your server>/api/auth/recover
```

**Without a code** it takes the server machine. The emergency command does not change a password; it makes another account the owner, and that owner can then give the old account a new password:

1. Register a second account, or take a trusted member's. The answer to a sign-in names its number (`user.id`): `curl -X POST -H 'content-type: application/json' -d '{"username":"<name>","password":"<password>"}' http://127.0.0.1:3001/api/auth/login`. Note the number of the old owner account too: the operator command `GET /api/operator/status` shows it as `owner_user_id`.
2. Make the second account the owner with `reset-owner`: see [SECURITY-MODEL.md](../SECURITY-MODEL.md), section 11.
3. Sign in with it, open Admin › People and reset the password of the old account.
4. Run `reset-owner` again with the number of the old account, sign in, and make recovery codes. That also ends any the second account made.

A copy of the data folder contains only fingerprints of the codes, never a code. An older backup still knows the codes that were unused then.

## What must be preserved

For a normal Docker/Podman deployment, the important host paths are:

| Path / value | Why it matters |
|---|---|
| `data/wabi-server/` | WabiDB streams/indexes/checkpoints plus persisted server secrets such as the generated root key/JWT secret when env overrides are not used |
| `data/wabi-server/uploads/` or explicitly configured `uploads/` | Default uploads are inside the data directory. Preserve the external path too when `WABI_UPLOADS_DIR=/app/uploads` is configured; bytes are not reconstructed from events |
| `.env` | Only if you use externally managed secrets/configuration; treat it as sensitive |
| `wabi.config` | Operator-friendly launch configuration when you use `scripts/launch.sh` |
| `plugins/` | Installed runtime plugin packages/configuration if plugin mode is used |
| optional helper config/certs | TURN, reverse-proxy, tunnel, or other operator-managed files needed by your deployment |

The **WabiDB root key is critical**. A backup of encrypted data without the key used to encrypt it may be unrecoverable. If `WABIDB_ROOT_KEY` is supplied externally rather than persisted under the data directory, back that secret up separately in a secure secret store. **Never add or change `WABIDB_ROOT_KEY` on a server that already has data.** It wins over the key file. The version that is live on 23 December 2026 starts with a wrong one without a word, and what is written then can no longer be rebuilt with either key ([what was seen](../plans/2026-12-23-update-rehearsal.md)). Since 24 December 2026 `main` refuses to start instead: see [the wrong root key](#the-wrong-root-key).

JWT material is also sensitive. Losing/rotating it is primarily a session/login problem; losing the WabiDB root key is a data-recovery problem. Release builds refuse the known development JWT default and signing keys shorter than 32 bytes, including persisted files and legacy `JWT_SECRET` overrides. Configure a strong random `WABI_JWT_KEY` explicitly when upgrading such an installation; keys are never silently replaced. A signing-key change invalidates existing sessions. First-boot secret publication uses a permanent advisory publication lock and atomically publishes complete synced bytes, including on filesystems without hard-link support.

### The wrong root key

*In `main` since 24 December 2026 (built 23 December 2026).*

Everything in the database is locked with one key: the file `wabidb/root_key` in the data folder, or the line `WABIDB_ROOT_KEY` in `.env`, which wins. At every start, before anything is written, Wabi tries the key on the newest, a middle and the first stored entry. When the key opens none of them and none of up to 64 more, Wabi does not start and says that this is not the key of this data, where the key came from, and what to do. It never prints a key and changes nothing in the database. One damaged entry does not switch the check off; only when too few entries can be read to tell does Wabi start as before.

- **The key came from `.env`:** if the line was added or changed, put the old value back, or take the line out if the server used its own file before. The message says so when the file does fit.
- **The key came from the file:** put the `root_key` that belongs to this data back; it is in every full backup.
- **The data went through a change of key long ago:** the server starts and writes a warning to the log. Keep every key that was ever used, and keep full backups: such data cannot be rebuilt from the log.
- **It was written with another key until just now,** and then the right key was put back: Wabi can stop with "not all indexed events could be recovered", and the log says that this data was written with more than one key. The last things written are then only in the log, locked with the other key. Start once with that other key, stop in the ordinary way, and put the right key back. Nothing is lost that way. Do not quarantine anything: that throws those last things away.
- **The right key is lost for good:** copy the whole data folder, then start with `WABIDB_ACCEPT_LOST_ROOT_KEY=yes`. What the saved state still holds can be read; the old log can never be read again. After the first change has been written the line is no longer needed; take it out.

An empty server, damaged entries, entries set aside by quarantine and entries from before encryption never count against a key. An older version of Wabi has no such check: never add or change `WABIDB_ROOT_KEY` on a server that already has data.

### After a full disk

*In `main` since 24 December 2026 (built 23 December 2026).*

When the disk is full, Wabi may stop taking messages and changes. It then says so in the log, on the screen of the server (`docker logs`), every ten minutes, and in Admin › Overview under the server's health. Reading still works. **Make room, then restart the server.** It does not start writing again by itself: after a write that broke off half way only a new start can find out what reached the disk. Everything that was confirmed as saved is there after the restart.

Two mistakes around this moment were repaired. In older versions an entry written after a full disk, without a restart in between, could be confirmed and yet be missing when the database was rebuilt; and a clean stop after a full disk could leave an index the next start refused.

### A damaged small file

*In `main` since 24 December 2026 (built 23 December 2026).*

Beside the database, small files in the data folder hold settings and lists. A damaged one is never written over without a copy and never switches something on. Admin › Rules overview names every damaged file to the owner and admins.

**These stop the start**, because starting without them would open something: `bots.json`, `server_center.json`, `channel_retention.json`, `node_registry.json`, `ai_connections.json`, `upload_registry.json`, `blacklist.txt` (a line that is not understood, or cut off at the end), `jwt_secret` (when it is empty or shorter than 32 characters) and `wabidb/root_key`. The message on the screen and in the log names the file, what it holds and what to do:

1. Copy the damaged file to a safe place.
2. Put the one from the newest backup in its place, best together with the rest of that backup.
3. Start again.

If there is no backup: removing `ai_connections.json` ends every AI connection and costs nothing else. Do not remove the others to get the server going. Without `server_center.json` closed rooms are open, without `channel_retention.json` messages are kept longer or shorter than was promised, without `bots.json` no bot is known as one, and without `upload_registry.json` nobody knows whose a file is.

**A `jwt_secret` that lost only a part** and still has 32 characters or more cannot be told from another key: the server starts, everybody is signed out once and signs in again, and nothing opens (seen in the [update rehearsal](../plans/2026-12-24-update-rehearsal.md)). Put the whole one back from a backup, or keep the new one.

**These only allow something, so damaged means "not allowed"**, and the server starts: `volunteer_boosters.json` (boosting is off) and `bot_post_policy.json` (no bot writes without being asked). Setting the switch again starts a new file; the old one is kept as `<name>.damaged-<time>`.

**These begin anew**, and the damaged one is kept as `<name>.damaged-<time>`: `job_queue.json` and `web_push.json` (every device has to switch notifications on again).

**`admin_policies.json`:** nobody new can join, bots are paused and no setting can be saved. Put a backup back, or, as the owner, choose "Start again" in Admin › Rules overview. It asks for the password, keeps the damaged file, and sets every rule to its strictest value: joining closed, bots paused, nothing handed to admins. The server's name and pictures are empty. Then open again what you want.

**An empty `blacklist.txt`:** Wabi never writes one, so it does not know who was banned. It starts and lets in **only the owner**. Put a backup back. If nobody is banned, say so in one of two ways: the owner chooses "Nobody is banned" in Admin › Rules overview, or whoever runs the server writes one line that begins with `#` into the file, for example `# nobody is banned`, and restarts. To empty the list by hand, leave such a line in it.

**A file that is gone.** Wabi remembers in `seen_files.json` which of these files it has had: `admin_policies.json`, `ai_spaces.json`, `upload_links.json`, `voice_policies.json`, `voice_listen_only_speakers.json`, `blacklist.txt`, `server_center.json` and `channel_retention.json`. When one of them is gone at a start, nothing it closed is opened:

- The first six are put back as a file that cannot be read (an empty one for `blacklist.txt`), and what is said about a damaged one holds: `upload_links.json`, for example, then opens no plain link. If even that cannot be written, on a full disk for example, only the owner is let in, as below.
- Without `server_center.json` or `channel_retention.json` **only the owner is let in** and nobody can join. Stop the server, put the file back from a backup and start again. Or the owner closes the rooms and sets the times again, and then chooses "Go on without it" in Admin › Rules overview, which asks for the password.
- Meanwhile everybody else is told "come again later" (503), not that their sign-in is over. Members, their connected AI apps and guests go on with the same sign-in as soon as the wait ends. A sign-in whose own time runs out meanwhile, as a guest's does, is over all the same.
- While `channel_retention.json` is missing **no message is deleted for its age**, because a room that keeps everything would look like one that keeps a day. Once the owner goes on without the file, every room without a time of its own deletes what is older than 24 hours, and that cannot be undone. Set the rooms that keep their messages first.

| What happened | What Wabi does |
|---|---|
| A new server, or a setting that was never saved | Starts as ever |
| The first start with this version | Remembers the files that are there. One that was lost before that is not noticed |
| The whole data folder is copied or restored | The list comes along and fits |
| A backup from before this version is restored | There is no list: starts as ever, and makes one |
| `seen_files.json` is gone or damaged too | Starts as ever. Damage is said in the log |
| Back to an older version and forward again | The older version does not know the list. A file lost there is noticed at the first start of the newer one |
| `server_center.json` or `channel_retention.json` is put back while the server runs | It is neither read nor written over, and settings in it cannot be saved. Restart the server |
| The owner already saved settings in a new one, and then the old file is put back | Wabi cannot tell the two apart and still lets in only the owner, who chooses "Go on without it"; the file that was put back holds |
| Back to an older version while one of the first six was put back as unreadable | It is a damaged file for that version too. Put the backup back first |
| You remove a file on purpose | Stop the server and remove `seen_files.json` as well |

Other files are not watched. Without `file_offer_policy.json`, for example, everybody's choice who may offer them files is back to accepted friends.

A file is remembered within a minute after it is first saved. Wabi replaces its files whole, so it never leaves half of one; if another program cuts `blacklist.txt` off between two lines, nobody can see that. After such an accident put the backup back.

**Only the database was put back, and the small files are newer:** account numbers those files name are not given to new people. Restoring the whole folder is still the right way.

## Exact retention policy

Include `channel_retention.json` in the stopped data-directory backup. It distinguishes Live mode and sub-day durations from WabiDB's whole-day compatibility policy, and records when each policy began so older messages keep their original lifetime. Startup validates and loads it before serving requests; damaged or unreadable state stops startup while preserving the file. Restore a matching backup rather than deleting the file or replacing it with an empty object. Removing it can change the storage mode or expiry of existing messages after restart. An older server binary does not understand the policy timeline: it can apply the latest setting to older messages and expire them early. Roll back the binary only with a matching stopped backup of both WabiDB and this sidecar, or migrate the timeline explicitly. See [message retention](../features/MESSAGE_RETENTION.md).

## Server Center arrival and moderation state

Include `server_center.json` in the stopped Authority data-directory backup. It stores community rules and acknowledgments, community role choices, moderation reports and actions, raid posture, and the minimal per-member pending-welcome marker. Restoring a stale copy can roll back rules acknowledgments, role access, moderation state, or first-visit progress. Restore it with the matching WabiDB and policy files; do not delete a damaged copy to make the server start.

In `main` since 24 December 2026 (built 23 December 2026): the file also holds `ownerSetupPending`, whether the owner of a new server has not yet finished or skipped the first-time set-up. A copy made before that offers the set-up to the owner once more after a restore; skipping it changes nothing. A copy made afterwards, or by an older version, does not. **Going back to an older version:** it ignores the field and leaves it out at its next save, so after the next upgrade the set-up does not open by itself; the owner still finds it on Admin › Rules overview. No rule depends on it.

## Admins-on-admins switch

`admin_policies.json` in the data directory holds the owner's "Admins can act on other admins" switch under the key `staff_peer_actions`, with who last changed it (`changedBy`) and when (`changedAt`). Restoring an older copy of this file, or promoting an experimental standby whose data directory received a sidecar copy of it, can bring the switch back ON with a stale `changedBy`/`changedAt`. After any restore or promotion, check Admin › Roles and turn the switch off if you did not mean it to be on. The server logs `staff_peer_actions: admins can act on other admins (owner switch is ON)` at startup when the switch is on. A missing or unreadable file reads as off.

## Who may turn guest access on

In `main` since 24 December 2026 (built 23 December 2026). `admin_policies.json` also holds `guest_access_opening` (`adminsMayOpen`, `changedBy`, `changedAt`): whether admins may let guests in. Only the owner may while the file or the setting is missing, or while either cannot be read. Restoring an older copy, or promoting an experimental standby, can bring "admins too" back. No startup log line names this setting: look at Admin › Rules overview after a restore.

**Going back to an older version:** it ignores the setting and keeps it in the file. Until the next upgrade **every admin can turn guest access on again**.

## Who handles reports, and the Reference Desk before sign-in

In `main` since 24 December 2026 (built 22 December 2026). `admin_policies.json` can also hold two more settings, each with who changed it last and when:

| Setting | Nothing saved | File or value cannot be read |
|---|---|---|
| `report_handling` (`moderatorsHandle`): who handles reports | moderators, admins and the owner | admins and the owner |
| `reference_desk_visibility` (`beforeSignIn`): may people who are not signed in read the Reference Desk | yes | no |

Restoring an older copy, or promoting an experimental standby, can bring an older choice back. No startup log line exists for them: look at Admin › Rules overview after a restore. It lists every rule as it holds now and names a settings file that cannot be read. A rule marked as not understood is damaged by itself: the server takes the strict side, and saving that setting again repairs it. When a whole file cannot be read, the page shows for each rule in it what the server does until the file is repaired or a backup is put back.

**Going back to an older version:** nothing has to be changed first. The older server ignores both settings and keeps them in the file, and they count again after the next upgrade. Until then moderators can handle reports again, and **anybody can read the Reference Desk without signing in, also when you had switched that off**. Take text out of the desk first if that matters.

## Who may add a call helper machine

In `main` since 24 December 2026 (built 22 December 2026). `admin_policies.json` also holds `call_helper_machines` (`adminsMayAdd`, `changedBy`, `changedAt`): whether admins may add a machine that carries calls. The owner and admins may while the file or the setting is missing. Only the owner may while the file or the saved value cannot be read. A value the server cannot read is replaced at the owner's next save; a whole file it cannot read is never written over, so repair it first. Restoring an older copy, or promoting an experimental standby, can bring "the owner and admins" back. No startup log line exists for it: check Admin › Infrastructure after a restore.

`node_registry.json` holds the paired machines and the pairing codes, and since then also who made each code. Restoring an older copy can bring back machines you removed and codes that were used or cancelled. Check the list of machines after a restore. A code from an old copy works for a day at most after it was made.

**Going back to an older version:** nothing has to be changed first. The older server ignores the setting, so any admin can add a call helper again. It keeps the setting in the file, and it counts again after the next upgrade. It drops who made a code or added a machine when it next saves `node_registry.json`. After the upgrade those machines keep working and show "not recorded", and a call helper code without a maker is refused under "the owner alone".

## Private access devices

`tailcat/keys.json` in the data directory holds the devices registered for private access and which of them are blocked. Without the file nobody has a device registered, and every block is gone. Restoring an older copy can bring back a device you forgot and lose a newer block. In `main` since 24 December 2026 (built 22 December 2026) a damaged file is left as it is: only the owner's devices stay on while the server runs, no key can be changed, and after a start with the damaged file no device gets in until it is repaired. An older version reads a damaged file as an empty list and writes over it at the next change.

## How safety rules treat admins

In `main` since 24 December 2026. `admin_policies.json` also holds the owner's choice under Admin › Safety rules, in the key `safety_rules_for_admins`: `{"mode", "changedBy", "changedAt"}`, where `mode` is `skip`, `block` or `full`.

| Situation | What Wabi does |
|---|---|
| The file or the key is missing | `skip`: the rules do not look at an admin's own messages. |
| The file cannot be read, or holds a word Wabi does not know | `block`: a matching message of an admin is refused, and no rule times out or bans an admin. The owner is never affected. |

**Going back to an older version.** It does not know the key, leaves it in the file, and applies every rule to admins in full, timeouts and channel bans included. When you return to the newer version the choice counts again. Restoring an older copy of the file brings back the older choice; check it after a restore.

## Bot download and room marking settings

This part and the next are for a build with human spaces (22 December 2026, in `main` since 24 December 2026).

The same `admin_policies.json` holds two more owner settings: `bot_blob_downloads` (may a bot's key download a file by its fingerprint) and `ai_space_marking` (may admins mark rooms as human or AI spaces). Both are on when the file or the setting is missing, and off when the file or the saved value cannot be read. Restoring an older copy, or promoting an experimental standby, can turn either back on. No startup log line exists for them: check both after a restore.

## Pause of all bots

The same `admin_policies.json` holds the owner's "Pause all bots" switch under the key `bots_paused`, in `main` since 24 December 2026. Bots run when the file or the setting is missing. Restoring an older copy, or promoting an experimental standby, can pause the bots or set them going again: check Admin › Channels after any restore. When the file cannot be read, or the saved value is malformed, every bot is refused; the pause check never refuses a person. While the whole file cannot be read the switch in Admin cannot be changed, because the server never writes over a file it cannot read: repair the file first. A malformed value alone is replaced when the owner resumes with the password. The server logs `bots_paused: every bot is refused (the owner's switch is ON, or admin_policies.json cannot be read)` at startup while bots are paused, and one warning when the file becomes unreadable.

## Private chats in the bot log

The same `admin_policies.json` can hold `bot_activity_log`, in `main` since 24 December 2026: whether the bot activity log the owner reads keeps the ids of private chats. A missing or unreadable value means they are left out, also after an upgrade. Nothing is removed from `bot_audit.jsonl`. Restoring an older copy can bring the ids back: check Admin › Privacy after a restore.

## AIs that answer each other

In `main` since 24 December 2026. The same `admin_policies.json` can hold two more owner settings: `bot_wake` (may AIs answer each other in rooms marked as an AI space, and may members' own AIs call the server's) and `ai_conversation_limits` (when they have to stop). With nothing saved AIs may answer each other, within the usual limits, and members' AIs may not call the server's. When the file or a value cannot be read they may not, and each limit is 1. Restoring an older copy can bring back older numbers, or turn a switch on again: check Server Center › AI after a restore. An older version of Wabi ignores both keys and keeps them in the file; there no AI answers another. Its Admin screen does not show them. A version that knows only the first switch of `bot_wake` drops the second when it saves, which turns it off. How far a conversation had come is never stored: after any restart a person has to call an AI again.

## How much AIs write, and who pays for a bot

In `main` since 24 December 2026.

- `admin_policies.json` can hold `bot_surface_limits`: how many forum posts AIs may write in a row, and how many forum, wiki and card writes one AI may make in a minute in one room. Nothing saved means 10 and 20. When it cannot be read each is 1. An older version of Wabi ignores the key and keeps it in the file; there AIs are not limited outside chat.
- `bot_ai_sponsors.json` in the data directory holds which member pays for which bot, and the Projects they shared it with. It holds account and room numbers, no names, keys or amounts.
  - **Missing:** no bot is marked, so everybody in a bot's Projects can use it. Removing the file therefore opens members' own bots: do not remove it to "repair" it.
  - **Cannot be read:** the server starts, and no Project Assistant request starts, resumes or goes on with any bot, and the server's bots answer nobody in chat. People's chat, cards and wiki work, and so do members' own AIs. Wabi never writes over the file. Damaged while the server runs, what was known holds and changes are refused.
  - **Repair:** put back the copy from the matching backup while the server is stopped. Or, as the owner, open the Assistant page of a Project and choose "Repair": the damaged file is kept as `bot_ai_sponsors.json.bad-<time>`, every bot is marked as the owner's own and shared with nobody, so that in chat they answer only the owner. Then the owner sets or removes the marks again.
  - **An older copy** can bring back an old mark or a share that was taken back. Look at the marks after a restore. A share for somebody who left the Project since does not come back.
  - **Going back to an older version:** it ignores the file and leaves it in place, and **every member of a Project can then use every bot in it**, and call it in chat. If a member pays for one, take it out of the Project or stop its worker program first. After you upgrade again the marks hold as before (rehearsed with `f66c6aa`, 23 December 2026).
- `owner_handover.json` in the data directory holds when the server last got another owner, who that is, and whether they said that they know about old bot keys. No keys and no names. **Missing:** nothing is shown. **Cannot be read:** the server starts, and Server Center › AI says that the list of bots with an old key cannot be given; give every bot a new key, or remove the file. The next handover writes it anew and keeps a copy of the damaged one. An older version ignores the file.
- `bot_requests.json` in the data directory holds the members' own AIs: who asked, the name and note of the request, the owner's answer, the AI account it became, and whether it is paused or retired. No keys. When a keeper changed who may call their AI, that is in the field `wake` of its entry.
  - **Missing:** nobody has an AI of their own. This is how every server starts. Never remove it to "repair" it: every member's AI would then look like the owner's, without the limits of its keeper.
  - **Cannot be read at the start:** the server starts and people notice nothing, but every bot is refused, the owner's too, and requests, approvals and pauses answer that they are unavailable (a pause by the owner is remembered until the repair or a restart). Wabi never writes over the file. The owner can still switch off or retire an AI.
  - **Damaged, taken away, or replaced by a copy that lacks an AI, while the server runs:** only members' AIs are refused. If an older copy is what you want, restart the server.
  - **Repair:** put back the copy from the matching backup. The server notices at the next request of a bot, without a restart, also when only the file's permissions were wrong. After an "it could not be marked as retired", retire that AI again.
  - **An older copy** can bring back an AI that was retired or paused since. Its key stays off in `bots.json` if that file is the newer one. Look at the list after a restore. If this file is newer than the database, account numbers can be given out twice: a line that names an account made only now is removed, and the server's log says so.
  - **Going back to an older version:** one from before members' own AIs ignores the file and leaves it in place. A member's AI is then a bot without its keeper's limits; nobody has its key. One that knows the file but not the field `wake` starts and takes a file with that field for unreadable: it refuses **every** bot with 503, the owner's too. Go forward again, or stop the server and take the `wake` fields out. The field is there only after somebody changed it. Not rehearsed with an older binary.
- `ai_connections.json` can hold sign-ins to members' own AIs. Their `channelId` is `@`. An older version reads the file and refuses them, as for a room that is gone. If `bot_requests.json` is missing or older, those sign-ins work for nobody.
- `member_ai_placement` in `admin_policies.json`: may members let their own AI into rooms. Nothing saved means yes, unreadable means no. An older version ignores it.
- The bot log (`bot_audit.jsonl`) has more lines and three more fields (`targetKind`, `targetId`, `via`). An older version reads them.

## Labels and awards of forums

In `main` since 28 December 2026. `forum_extras.json` in the data directory holds the labels staff set for each forum, and the awards people gave: which post, who gave it, who got it, when, and the reason in their words. Scores are not in it; they are counted from the posts and votes in the database.

- **Missing:** every forum is without set labels, and nobody has given an award. Labels that threads carry are in the database and stay. People can give the awards they earned once more.
- **Cannot be read:** the server starts and forums work, without set labels and awards. Neither can be changed, and Wabi never writes over the file. Put a backup back and restart. To begin anew, stop the server and move the file away.
- **An older copy** brings back awards staff took off since, and gives people back the ones they gave since.
- **Going back to an older version:** it ignores the file and leaves it in place. Threads keep their labels: the first is the category there, the others are tags.

## Deleting channels, and look-alike names

In `main` since 24 December 2026. The same `admin_policies.json` holds two more settings that only the owner changes:

| Key | Value that relaxes it | Missing, unreadable or damaged |
|---|---|---|
| `channel_deletion` | `{"adminsMayDelete": true}`: admins delete channels too | Only the owner deletes channels |
| `account_names` | `{"refuseLookAlikes": false}`: only exact copies of a name are refused | A name that looks like another account's is refused |

- **After a restore.** An older copy, or an experimental standby you promote, can bring a relaxed answer back. Check Admin, Channels and Admin, People. The server logs `channel_deletion: admins may delete channels (owner setting)` or `account_names: look-alike names allowed, exact copies refused (owner setting)` at startup while one is relaxed.
- **A file that cannot be read.** Both strict rules apply, the owner can still delete channels, and the switches cannot be changed until the file is repaired. The server never writes over a file it cannot read.
- **An older Wabi version** ignores both keys. There every admin can delete channels again, whatever the switch said, and look-alike names are refused. The keys stay in the file, so a newer version finds them again.
- **After an upgrade**, admins (the accounts in the operator's `admin_user_ids` list included) can no longer delete channels until the owner turns the switch on. A server with no owner account cannot delete channels until ownership is given to somebody, or until the operator writes `channel_deletion` into the file while the server is stopped.

## AI connections

`ai_connections.json` in the data directory holds the AI invites and hashes of their sign-ins. A missing file means no AI connections. A damaged one stops the start: restore it, or remove it, which ends every AI connection. An older copy can bring back an invite you removed since, but not its access if `bots.json` is newer: the bot of a removed invite is switched off there. Restore the two files together, and check Server Center › AI afterwards.

**Going back to a version without whole-server invites** (they are in `main` since 24 December 2026): nothing has to be changed first. The older server starts with the same file. Invites for one Project keep working. A whole-server invite is refused there: its AI gets no room and no new sign-in, because the older server takes it for an invite to a room that does not exist. It does not show in the older version's screens. The rooms its bot was let into are kept. After you upgrade again the invite works as before; an AI app that dropped its sign-in meanwhile has to sign in again. If you do not want that, remove the invite before you go back. Rehearsed on 22 December 2026 with two binaries and made-up data: this version, then the one from `d1e2701`, then this version again.

## Guest picture settings

`admin_policies.json` also holds `guest_profile_images` (may guests use a picture and banner of their own; only the owner changes it) and `guest_default_media` (the picture and banner shown for a guest who has none; the owner and admins change it). Guests may use their own while the file or the setting is missing. If the file or the saved value cannot be read, guests show no picture of their own. Restoring an older copy can bring an old answer back: check Settings › Admin after a restore.

`lore_roles.json` holds the Lore roles, the default access and the switch "Guests may change files" (`guestFileChanges`). The switch is off when it is missing or the file cannot be read. An older program drops it at its next save, which also means off.

## Human space marks

`ai_spaces.json` in the data directory says which rooms AI accounts may not open, when each room last opened to them again, and who made the last 500 changes. Keep it with the rest of the data. Without the file every room is open to AI accounts that were let in, and old human-space chat becomes readable to them. Restoring an older copy can bring back old marks and lose those times, with the same effect: after a restore, check the rooms in Admin › Channels before you switch bots on. While the file cannot be read, AI accounts are kept out of every community room; people are not affected. Repair the file, or let the owner use "Reset AI settings" in Admin › Channels, which keeps the unreadable file under another name. Either way, chat, forum posts and reactions written before that moment stay hidden from AI accounts. A repair is recognised by the empty file `ai_spaces.json.damaged` next to it, which the server removes itself; replacing the whole data directory from a backup takes that file away too, and then the times in the backup hold.

## Voice room rules

Two files in the data directory hold the rules of voice rooms. Keep them together.

- `voice_policies.json`: capacity, focused audio, and how people come in (open, start muted, listen only).
- `voice_listen_only_speakers.json`: who may still speak in a room while it is listen-only (`owner`, `admins` or `moderators`). In `main` since 24 December 2026.

What happens when something is missing or broken:

| Situation | What Wabi does |
|---|---|
| The second file, or a room in it, is missing | A listen-only room lets only the owner speak. Any other room counts as "the owner and admins". |
| Either file cannot be read, or holds a word Wabi does not know | Nobody can join or be moved into any voice room, and the room settings cannot be saved. |
| Repair | Stop the server. Correct the file, or move it away. Start the server. Without the second file listen-only rooms are at their strictest. Without the first file every room is open. |

**Going back to the previous version.** It does not know the second file. It leaves the file alone, and a listen-only room then silences everybody, the owner included. Nothing opens. When you return to the newer version, the choices are there again, also when rooms were saved in between. Two things to know: a room that was made listen-only by the previous version and has no saved choice lets only the owner speak afterwards; and a backup or an experimental standby copy made by the previous version does not carry the second file.

Mutes and deafens that staff put on somebody are stored as before, and still per room. The newer version also applies them in the rooms under that room. The previous version does not: after going back, somebody muted in the main room can speak in its breakout rooms again. The mute itself is not lost.

## Voice moderation upgrade recovery

Older server builds committed mute/deafen events without projecting them into
enforced restrictions. The corrected engine detects those ignored-event
markers in an older snapshot and rebuilds restrictions from committed history
before serving requests. It preserves legacy JSON payloads and does not alter
postcard record schemas. Mutes honor their expiry; `i64::MAX` is indefinite,
and deafen persists until an undeafen event.

Keep the full matching WabiDB data tree, including streams, commit index,
snapshot, and root key, when upgrading. This one-time repair validates all
indexed pre-checkpoint kind-1 history because the old snapshot markers do not
identify every affected pair. Missing or corrupt required history blocks
startup instead of treating affected users as unrestricted. Preserve the
failed tree and restore a matching stopped backup; do not delete the markers
or create empty restriction indexes to bypass recovery.

## Experimental encryption registry

Include `e2ee_state.json`, when present, in the full stopped data-directory backup. It stores device public keys and wrapped room-key metadata; it is separate from WabiDB's at-rest root key. Keep client-owned private keys and local browser data under their own recovery procedures—an Authority backup does not recreate them.

If Wabi reports that encryption state cannot be read, preserve the damaged file and restore the registry from the matching backup. Do not remove it or replace it with `{}` to make sending resume. Malformed or unreadable state pauses sends and registry updates; a missing file is still treated as an unused registry. That means a data directory restored or moved without `e2ee_state.json` puts every room that had experimental encryption back on the earlier server-readable policy: new plaintext messages are accepted there and stored as server-readable, even though the room's history is ciphertext. Always copy the registry with WabiDB. Restoring an older valid registry can roll back device revocations and room epochs, so this is not a standalone safe rollback procedure. Coordinate recovery of the complete instance and affected devices.

## Shared conversation notes

The follow-up Shared notes feature writes `conversation_notes.json` beside the WabiDB data, outside WabiDB's event log. Preserve it with the **stopped** Authority data-directory backup, including when restoring to another machine. A WabiDB-only export cannot recover these notes. Personal browser Notes are separate and require their own client-side backup.

The sidecar holds readable note text for server-readable rooms and signed ciphertext envelopes for experimental encrypted rooms. Treat it and its backups as sensitive. A missing sidecar means no saved shared notes; an unreadable or damaged sidecar is preserved and note operations fail closed rather than silently replacing it. If recovery is needed, keep the damaged file for diagnosis and restore `conversation_notes.json` from a matching stopped backup with the corresponding WabiDB and `e2ee_state.json` state. Recipients still need their client-owned keys to decrypt encrypted notes. Removing a note or room from the live server does not erase earlier backups.

## An unfinished community set-up

In `main` since 28 December 2026. `community_setup.json` holds the plan of a set-up while it is built. Keep it with the matching database. Rooms that were made and not opened yet are closed to everybody, also after a restore; Admin › Channels offers to go on or to take them back. An older server does not know that they are closed, and does not start when the server has more than 16 listed roles: finish or take back a set-up, and use the backup from before the update, before you go back to an older version.

## Choices about private chats

In `main` since 24 December 2026. Three small files in the data directory hold what people chose about their DMs and groups. None of them holds message text, but `conversation_hidden.json` shows who had a DM with whom, so treat it and its backups as private. Keep all three with the matching database.

| File | What it holds | Missing | Cannot be read |
|---|---|---|---|
| `conversation_hidden.json` | who deleted which DM, and since when its history is hidden from them | nobody deleted anything | every DM is closed for everyone and leaves the lists; groups and channels work |
| `conversation_bot_workspace.json` | the DMs and groups that let bots change notes, whiteboards, albums, forum posts and wiki pages | off in every chat | off in every chat; people are not affected |
| `file_offer_policy.json` | who may offer each person a file directly | accepted friends only | no direct file offer passes; other uploads work |

A damaged file does not stop the start, and Wabi never writes over it. Stop the server, keep the damaged file for diagnosis, put back the copy from the matching backup, and start again: the files are read only when the server starts. Removing `conversation_hidden.json` opens the DMs again, but **people then see the DMs they had deleted, with everything in them that was not erased yet**. The same happens when an older copy, or only the database, is restored. A DM that both people deleted is erased from the live server only, not from earlier backups.

**Going back to an older version.** An older server ignores the three files and leaves them in place. While it runs: a deleted DM shows in the list again, with its history, for the person who deleted it; one person's delete removes the DM for both, as it used to; bots may change things in private chats without the switch; everybody may send direct file offers to everybody. An erase that was not finished stays unfinished. After you upgrade again the saved choices hold as before (rehearsed with `f66c6aa`, 23 December 2026).

## Field pilot sessions

The optional local field pilot is disabled by default. Set `WABI_FIELD_PILOT=1` when starting the Authority for a supervised adult/test-account trial; `GET /api/field/capability` then returns `{"enabled":true}` to a signed-in caller. Since December 2026 (owner's answer 39; in `main` since 22 December 2026), every `/api/field` path answers 401 to a caller with no credential whether the pilot is on or off, so a stranger cannot tell whether it is on; a signed-in caller (guests and bots included) gets 404 when it is off. Only a server owner/admin can create a session. Invited registered participants must explicitly consent before seeing the shared session or reporting. No field session routes work when the flag is absent. The pilot writes `field_sessions_v1.json` in the Authority data directory. It contains the active session roster, consent state, and each participant's latest manual check-in and map position in **server-readable plaintext**. The Authority operator and anyone with the data directory or a stopped backup can read the file. The optional map image path points to a public `/uploads/` asset; use only a generic, non-sensitive background image.

Include this sidecar in the **stopped** full data-directory backup. A WabiDB-only export cannot recover it. A missing file means no saved field sessions; a damaged or unreadable file makes field operations fail closed. Restore a matching backup after preserving the damaged file for diagnosis. Ending or leaving a session removes its live records; expiry removes them on the next field API request or the Authority's 30-second sweep while the pilot is enabled. The first sweep also runs at startup. Neither action erases earlier backups or proves erasure of old filesystem blocks. Keep and destroy backup copies according to the outing's agreed retention policy. A restored older backup can reintroduce a location report or prior consent state, so review restored field sessions before allowing members onto the restored Authority.

## Upload registry and revocations

Include `upload_registry.json` in the stopped data-directory backup with the matching configured uploads directory. It contains upload ownership and revoked filenames. New revocation decisions also enter WabiDB events and are merged into the registry at Authority startup; upload metadata and bytes still need their matching stopped copy. A malformed registry blocks Authority startup. A missing registry also blocks startup when the uploads directory is nonempty, because the server cannot tell whether old upload URLs were revoked. An absent or empty uploads directory can start without a registry on a fresh installation. The registry is saved before the first upload writes a byte, so a new server that is stopped during that upload starts again (in `main` since 24 December 2026; before, it refused).

If startup reports a missing or damaged registry, keep the Authority stopped. Preserve the current data and uploads trees for diagnosis, then restore the **matching stopped** data and uploads trees, including `upload_registry.json`, from a trusted backup. Do not create an empty registry or copy one from a different point in time to clear the error. If this is a legacy installation that never had a registry, keep its existing uploads out of the served directory while you inventory their ownership and past access policy; do not publish the old URLs as if they were fresh uploads. A valid but stale registry is repaired only for revocations already represented in the matching WabiDB history; older unimported decisions and upload ownership cannot be reconstructed from those events. See the [local persistence check](../testing/UPLOAD_REVOCATION_RECOVERY_2026-09-27.md).

## How uploaded files open

In `main` since 24 December 2026 (built 23 December 2026). `upload_links.json` in the data directory holds the owner's two settings from Admin › Storage: `plainLinksWork` (do files open from a plain link) and `linkHours` (how long a signed link lasts, 1 to 168), with who changed them last and when. It holds no link and no key. Keep it with the rest of the data.

| | Files open from a plain link | A signed link lasts |
|---|---|---|
| The file is missing, or nothing was saved | yes | at most 12 hours |
| The file cannot be read | **no**, only signed in or with a signed link | at most 1 hour |

If the server had the file before and it is gone at a start, that counts as "cannot be read" (see "A damaged small file").

**After a restore, look at Admin › Storage.** A backup without this file and without `seen_files.json`, or an older copy, opens every file for anyone who has its address again if you had switched that off since. A damaged file does not stop the start. The log names it as an error, and saving the settings again in Admin › Storage repairs it; a copy of the damaged file stays beside the new one as `upload_links.json.damaged-<time>` and can be deleted once you have looked at it.

**Going back to an older version:** nothing has to be changed first, but the older server does not know this file. **Every uploaded file then opens again for anyone who has its address, also when you had switched that off.** The settings stay in the file and count again after the next upgrade. An older experimental standby copy does not copy the file. Files that a deleted message closed stay closed: they are in `upload_registry.json` and in the event history like every other removed file, and older versions refuse them too.

`upload_closings.json` beside it names deleted messages whose files were being closed when the server stopped; the next start finishes them. It is nearly always empty. Without it such files stay open, so keep it with the rest of the data. An older version ignores it. In `main` since 24 December 2026 (built 23 December 2026) it also names deleted rooms whose files are being closed, and closed files that are still to be erased, for example until a report is closed. Without it, or after an older version saved it, those stay on the disk, closed.

### Erased files and backups

In `main` since 24 December 2026 (built 23 December 2026). `admin_policies.json` can hold `erase_deleted_message_files` (`eraseFromDisk`, `changedBy`, `changedAt`): whether the files of deleted messages are also erased from the uploads folder. Off while the file or the setting is missing; nothing is erased while either cannot be read. An older version ignores it and erases nothing.

- **A backup keeps what is erased later.** To be rid of a file altogether, also remove the backups that hold it. How long those are kept is up to you.
- **Restore the database and the uploads folder from the same backup.** An older database with a newer uploads folder misses files that were erased since, and the server then refuses to start ("published upload bytes are missing or changed"). That already held for "Delete bytes" in Admin › Storage.
- **A backup from before a delete brings the message and its file back**, open as they were.
- A live backup waits until an erase that has begun is done, and new ones wait for the backup, so it never holds half of one. When you copy the folders yourself, stop the server first.
- `erased_message_files.jsonl` in the data directory says who caused each erase. It names accounts and files; keep it with the rest, or remove it when you no longer need it.

Changing the server's sign-in secret ends every signed link, like every sign-in. The app fetches new ones after people sign in again.

## Community entry-point roster

The Authority imports an existing `community_roster.json` once into the WabiDB event store. Subsequent owner changes are canonical WabiDB events; the legacy file remains as it was and can be stale. Preserve the whole stopped data tree, including both WabiDB and any legacy file. A restored Authority with the same root key re-signs the database roster under the same community identity. Database catch-up can carry this roster event, and an optional narrow sidecar lane can copy selected files, but neither creates a consistent whole-instance recovery point. An older binary may use the stale file or fail to replay the new event; roll back only with a matching stopped backup or a deliberate migration.

## Safest supported backup: stop, copy, start

Until a live/hot-backup protocol has a documented consistency guarantee, take file backups while the Authority is stopped. If people or AIs are on the server, [tell them first](FRESH_INSTALL.md#before-you-stop-the-server).

### Docker / Podman example

From the Wabi repository/deployment directory:

```bash
docker compose stop wabi-server

# Choose a secure destination outside the live Wabi tree.
mkdir -p ../wabi-backups/2026-09-14
cp -a data/wabi-server ../wabi-backups/2026-09-14/
cp -a uploads ../wabi-backups/2026-09-14/

# If present and used by this deployment:
cp -a .env wabi.config plugins ../wabi-backups/2026-09-14/ 2>/dev/null || true

docker compose start wabi-server
```

Then verify:

```bash
curl -f http://localhost:3001/livez
curl -f http://localhost:3001/readyz
```

### Binary (cargo) example

When you run `./target/release/wabi-server --data-dir ./data/wabi-server ...` yourself (INSTALL.md cargo path), from the directory you started it in:

```bash
# Stop the server: press Ctrl+C in its terminal and wait for the prompt to return.

mkdir -p ../wabi-backups/2026-09-14
cp -a data/wabi-server ../wabi-backups/2026-09-14/
# Only if you set WABI_UPLOADS_DIR, or use .env / wabi.config / plugins:
cp -a uploads .env wabi.config plugins ../wabi-backups/2026-09-14/ 2>/dev/null || true

# Start it again with the same command as before, then check:
curl -f http://127.0.0.1:3000/readyz
```

With the default configuration uploads live in `data/wabi-server/uploads`, so the first `cp` already holds them.

A backup is not proven merely because files were copied. Periodically restore one to a separate machine or isolated directory and prove the application reaches readiness and the expected accounts/content can be read.

### Archive example

After stopping the server, you may archive the copied backup directory:

```bash
tar -C ../wabi-backups -czf ../wabi-backups/wabi-2026-09-14.tar.gz 2026-09-14
```

If the archive contains `.env`, persisted secrets, private uploads, or WabiDB data, treat the archive as sensitive community data. Encrypt it at rest and restrict access.

### Candidate encrypted stopped-instance tool

The working tree also contains `wabi-instance-snapshot`, a separate binary built from the `wabi-server` package. The Docker/Podman image ships only `/wabi-server`, not this tool; build it from the same checkout or tag you run and run it on the host's data directory while the container is stopped. The `wabi-server` package embeds `frontend/build`, which a checkout does not contain, so create an empty folder first: from the checkout, run `mkdir -p frontend/build`, then `cargo build --locked --release -p wabi-server --bin wabi-instance-snapshot` (it lands at `target/release/wabi-instance-snapshot`). The host needs the Rust version named in `rust-toolchain.toml` (1.93; rustup picks it up from that file), `pkg-config` and `libssl-dev` (the Debian/Ubuntu names; the Dockerfile installs the same two). Without a host toolchain, build it in the Rust image the Dockerfile uses: `docker run --rm -v "$PWD":/src -w /src docker.io/library/rust:1.93 sh -c 'apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev && mkdir -p frontend/build && cargo build --locked --release -p wabi-server --bin wabi-instance-snapshot'` (`podman run` takes the same arguments; add `:Z` to the volume on SELinux hosts). A tool built in that image links against its glibc and OpenSSL; if it does not run on your host, run it inside the same image with the data directory mounted. The empty folder only lets this tool compile: a server built from that checkout would serve no web app, so build the server itself with the frontend as described in the installation guide. What was tried: in a fresh clone with no `frontend/build`, `cargo check --locked -p wabi-server --bin wabi-instance-snapshot` stopped with `#[derive(RustEmbed)] folder '.../frontend/build' does not exist`, and passed after `mkdir -p frontend/build` (Rust 1.93.1, Linux). The container build and the release build were not run there. It streams a stopped Authority's complete data and uploads trees into an age-encrypted archive without writing a plaintext archive to disk. It holds the WabiDB advisory writer lock throughout stopped operations and refuses a live owner or an unresolved legacy root `.lock`, symlink/special-file inputs, an output inside the source tree, and missing persisted JWT or WabiDB root-key files. Persistent lock inodes and secret-publication lock files are runtime coordination metadata, excluded from archive content and passive-state hashes. Restore decrypts into a new, private directory and checks each file's hash before publishing that directory. It never merges into an existing Authority directory.

Generate the private key on the recovery machine and keep it there:

```bash
wabi-instance-snapshot keygen --identity-file /secure/wabi-recovery.agekey
```

After stopping the Authority and confirming its data is idle, copy the printed recipient to the source machine and export using the **actual** configured data and uploads paths:

```bash
wabi-instance-snapshot export \
  --data-dir /srv/wabi/data \
  --uploads-dir /srv/wabi/uploads \
  --recipient "age1REPLACE_WITH_PRINTED_RECIPIENT" \
  --output /secure/wabi-stopped.age
```

Move the encrypted archive to the recovery machine and restore it into a path that does not exist yet:

```bash
wabi-instance-snapshot restore \
  --input /secure/wabi-stopped.age \
  --identity-file /secure/wabi-recovery.agekey \
  --target-root /srv/wabi-recovered
```

A plain restore signs everyone out. It writes a new random sign-in key to `data/jwt_secret` (64 hex characters, mode 0600) in the restored copy, and a marker file, `data/signed-out-on-restore`, that holds the time of the restore. Anyone on the machine may read the marker (mode 0644): it holds no secret, and the server often runs as another user than the tool. On its first start from that copy, before it answers any request, the Authority signs every account out through its existing revocation list and then removes the marker; if it cannot record the sign-out or remove the marker, it refuses to start. So every sign-in made before the restore (access and refresh tokens) and every Lore connect token (`wabi-sync` login) made before it is refused, even when the server takes its key from `WABI_JWT_KEY` or `JWT_SECRET` (for example from `.env` under Docker Compose) and that value was not changed; people sign in again, and `wabi-sync` users run `wabi-sync login` again. Push devices registered before the restore are cut off by that sign-out (they stay in `web_push.json` until the server next tries to notify them, then are dropped). Background push usually returns by itself when a person signs in again on a device that still allows notifications; otherwise they turn Notifications off and on again in Settings › Notifications. **Guests cannot come back after a restore:** they have no password to sign in again with, and a guest account without a connection is removed a few minutes later, as always; their messages stay. The archive and the original tree keep their old key and get no marker. The command prints this, together with what the backup cannot contain: bans, password and role changes, revoked bot keys, revoked invites and used recovery codes from after the backup are not in it, so repeat them; bot keys revoked since work again (they are not ended by the sign-out). The server prefers `WABI_JWT_KEY` or `JWT_SECRET` over the file, so with one of those set the new file key is not used; the sign-out still happens, but whoever has that environment value can still make new sign-ins, so set a new value (for example from `openssl rand -base64 48`) if it may have leaked. The restore prints a separate warning when it can see one of these variables in its own environment. Helper machines that check sign-ins with the same key need the new value too. `--controlled-move` and `--passive-replica` restores, and inactive live (V2) checkpoints, do not write a new key or the marker; a restore made by copying files with `cp` keeps the old key until you run `rotate-signing-key` (step 7 below).

An archive or desktop snapshot taken of a restored copy before its first start still carries `data/signed-out-on-restore`, so any restore of it also signs everyone out at its first start. If the server refuses to start because it cannot record the sign-out, fix the cause (for example free disk space) and start again; do not delete the marker to get past the refusal, or every old sign-in stays valid. The one exception is the server's own message that everyone was signed out but the marker could not be removed: the sign-out is then recorded, and it asks you to remove the marker by hand.

**Check the clock before the first start.** The sign-out covers every sign-in made up to the latest of three times: the restore's time, the newest change in the restored data, and the server's clock at its first start. If the clock of the restoring machine and the clock of the server are both behind (a small computer with no clock battery, before it gets the time from the internet), sign-ins the old server made after the backup can stay valid when the server reads `WABI_JWT_KEY` or `JWT_SECRET` from `.env`. The restore warns when its clock is earlier than the newest change in the data. The server starts all the same and writes an error to its log when its clock is more than five minutes earlier than the restore or the data; people can sign in at once either way. A clock that runs ahead leaves no gap: a sign-in made after a restore with such a clock ends when you restore the backup again. One more gap is known: sign-ins the old server made while its own clock was wrongly set to the future, longer ago than the last 1000 changes in the data. Whatever the clocks say, a new key ends every earlier sign-in: before the first start, change the key the server uses (WABI_JWT_KEY if it is set, otherwise JWT_SECRET) to a new random value of at least 32 characters, for example the output of `openssl rand -hex 32`, and give helper nodes the same value. After the first start, with the clock right, the owner can also end every sign-in with `POST /api/admin/revoke/all` (see `docs/SECURITY-MODEL.md`); no screen has a button for it.

For a trusted remote site, the separate [encrypted instance inbox](ENCRYPTED_INSTANCE_INBOX.md) can stream and store this ciphertext under an immutable ID, then provide a hash-checked download. It was exercised with a disposable loopback export/send/fetch/restore fixture. It does not make the backup live or ready for automatic promotion.

The command prints the restored data and uploads paths. Keep the original Authority fenced/stopped, supply any external config or services from the [instance recovery inventory](../architecture/INSTANCE_RECOVERY_INVENTORY.md), and verify the restored server before changing traffic. Losing the age private key makes the archive unreadable. An interrupted restore can leave a private `.wabi-restore-*` staging directory; inspect and remove it only after confirming no restore is running. For a planned move between two hosts, use `restore --controlled-move` and the fence receipt below; a plain restore is for isolated backup inspection or a separately controlled disaster recovery decision and does not prevent a second writer from starting.

The export/restore path is a **stopped backup and isolated restore**, not a hot snapshot or automatically promoted standby. The separate guarded move commands below require operator control of the old writer. The snapshot tool holds the local advisory lock during export, fencing participating current binaries. It cannot fence older binaries that ignore that lock, another filesystem copy, or an independently writable host; keep all old writers stopped. Historical backups may contain content later deleted or expired, so restoring an older archive requires the normal retention/privacy review. External plugin/Lore stores and environment-managed secrets remain separate. The tool refuses missing persisted core-key files, but cannot prove that a running deployment actually used those files when environment overrides were set; preserve and restore the root-key override separately, and consider replacing a sign-in key override after a plain restore (above).

If `data/wabidb/writer-fenced-v1` exists in an archive, the restored WabiDB engine rejects new local canonical commits and the full Wabi Authority refuses to boot from that tree. Keep that marker with the data. Deleting it does not establish a safe promotion: the previous Authority may still be writable, and no distributed lease exists yet.

### Candidate controlled move of a stopped Authority

For an operator who controls both machines, the snapshot tool can retire the **old stopped data tree** before creating its replacement. This is a planned move, not failover of an unreachable Authority. Fence the old tree before export so the archive itself proves it was made from a fenced source; no later canonical WabiDB write should be acknowledged by that tree. Keep the old process stopped throughout.

1. While the old Authority is healthy, publish the intended new HTTPS URL as an approved Anchor entry point and verify it reaches the old Authority. Let clients fetch the signed roster before the move; otherwise a dead original address cannot tell them where to connect. A plain HTTP private URL still requires manual sign-in under the current client rules.
2. Stop the old Authority and verify its process exited. Leave the persistent `wabidb/.lock` in place; the snapshot tool must acquire its OS lock. If a legacy root `.lock` exists, confirm every old Wabi process is stopped before removing only that legacy file. Never remove the engine lock to force the snapshot tool past a live writer. Run `wabi-instance-snapshot fence-stopped --data-dir /srv/wabi/data` on the old machine. It durably writes `wabidb/writer-fenced-v1` and checks the locks again. Keep the marker in place. Then export the encrypted whole-instance archive as above. An archive made before the fence is refused by `restore --controlled-move`.
3. Move the encrypted archive to the new, isolated machine. Restore it with `wabi-instance-snapshot restore --input /secure/handoff.age --identity-file /secure/wabi-recovery.agekey --target-root /srv/wabi-recovered --controlled-move`. The restore verifies that the archive contained the old writer fence, removes that fence only from the inactive replacement copy, and writes a private `data/wabidb/activation-pending-v1` marker. Both WabiDB writes and the full Authority startup refuse the replacement while it is pending. Keep it stopped.
4. On the **old** machine, run `wabi-instance-snapshot fence-stopped --data-dir /srv/wabi/data --archive /secure/handoff.age --receipt /secure/fence-receipt.json`. This form now requires the old writer fence to exist already; it checks the locks and writes a private proof bound to the exact encrypted archive. If it reports an error, treat the move as unsafe until the old process and both data trees have been inspected. Copy the receipt to the new machine over the protected operator channel.
5. On the **new** machine, run `wabi-instance-snapshot activate-restored --target-root /srv/wabi-recovered --receipt /secure/fence-receipt.json`. This checks the restored root key, encrypted archive hash and old-host proof before durably removing the pending marker. A missing, altered or different-archive receipt leaves the copy inactive. Start the restored Authority with matching external secrets/configuration. Verify readiness, login, representative messages, uploads and deletion/retention state. Publish a new signed roster version that labels the new URL as Authority and removes or retires the old entry, then shift traffic. Keep the old tree fenced.

The receipt is a workflow guard bound to the encrypted archive and its persisted root key. It records the old tree's fence at receipt time; the archive's embedded fence establishes that it was exported after the fence was present. It cannot independently attest the state of a remote machine or detect an operator removing the fence and restarting the old Authority between steps. Because the restored archive contains the same root key, a person with the decrypted restore could fabricate an equivalent receipt. Keep control of both hosts and activate only one replacement copy. This is not a distributed lease and cannot prevent another unfenced copy from starting. The procedure cannot safely promote a standby while the former Authority is unreachable or merely partitioned: it cannot place a fence on a machine the operator cannot control. It does not create a live checkpoint or choose a writer by quorum. Do not remove the marker from the old data tree to rejoin it; reconcile or reseed from the current Authority instead.

### Rejoin the retired machine as a passive copy

After a controlled move, the old machine must receive the **new Authority's** state, including writes made after the move. Keep its original data tree and `writer-fenced-v1` marker untouched. Stop the new Authority for a complete encrypted export of its current data and uploads trees. Use the recipient printed by `keygen` for the operator-held recovery identity:

```bash
wabi-instance-snapshot export \
  --data-dir /srv/wabi-new/data \
  --uploads-dir /srv/wabi-new/uploads \
  --recipient age1YOUR_RECIPIENT \
  --output /secure/reseed.age
```

Transfer that archive over the protected operator channel, then restore it into a **new empty directory** on the returned machine with `--passive-replica`:

```bash
wabi-instance-snapshot restore \
  --input /secure/reseed.age \
  --identity-file /secure/wabi-recovery.agekey \
  --target-root /srv/wabi-reseeded \
  --passive-replica
```

A passive restore never writes the sign-in key: the restored copy has no `data/jwt_secret`. Copy it by hand from the stopped old Authority before `activate-passive` (below); until then the copy cannot be activated.

Resume the new Authority after its stopped export is durably published and its original data tree is intact. Check the restored community root key, representative users/permissions/content and upload hashes against that export. The restored `data/wabidb/writer-fenced-v1` must remain present; the full Authority must refuse to boot from this tree. The [experimental receiver](EXPERIMENTAL_DB_REPLICA.md) can then use that passive tree for further catch-up under its stated limits. It cannot serve clients while fenced. A disposable [controlled-move process check](../testing/CONTROLLED_MOVE_RECEIPT_2026-09-27.md) covers the reseed sequence on one machine. A [two-network field run](../testing/REMOTE_CONTROLLED_MOVE_2026-09-27.md) moved the stopped Authority from Iyoku to Ronin and reseeded Iyoku as a fenced passive copy. Recovery from an unreachable old Authority and automatic failover remain unproven.

### Candidate controlled move from a caught-up passive copy

`seal-passive-move` and `activate-passive` provide a guarded **planned move** when an operator can stop and fence the old Authority and the passive copy has already caught up. They compare the entire configured data and uploads trees, including sidecars and keys. The generated projection snapshot is compared by decoded, order-normalized content and watermark because its byte ordering can differ after replay. The SQLite read model (`wabidb/projections/read-model.sqlite3`, messages and channels) is compared the same way, by its rows and not its bytes, because a file rebuilt from the log holds the same rows in a different layout; its `-wal` and `-shm` side files are not compared. A read model whose write-ahead log still holds frames, or that fails SQLite's integrity check, makes the comparison fail (test: `core/crates/wabi-server/src/instance_archive/mod.rs::tests::passive_move_claims_compare_the_read_model_by_content_not_bytes`). This is a check at a stopped boundary; the live receiver still reports `fullInstanceReady: false` and does not declare its own promotion readiness.

1. While the old Authority is healthy, confirm the candidate is on a trusted host with matching external secrets, plugin data and services, and arrange an approved client entry point as in the stopped move above. Wait for WabiDB, upload and sidecar copying to settle; this status alone does not prove completeness.
2. Stop the old Authority and passive receiver. Verify both process exits on each host. Keep each `wabidb/.lock` inode; the stopped tool checks and holds actual OS ownership. Resolve a legacy root `.lock` only after every old process is stopped. If the receiver left an **empty** `uploads/.replica` staging directory, remove it with `rmdir`; if it is nonempty, leave the copy fenced and resolve the unfinished transfer. Keep the old Authority stopped and run `wabi-instance-snapshot fence-stopped --data-dir /srv/wabi-old/data` there. Verify that this old tree refuses Authority startup.
3. On the old host, run `wabi-instance-snapshot seal-passive-move --data-dir /srv/wabi-old/data --uploads-dir /srv/wabi-old/data/uploads --receipt /secure/passive-move-receipt.json`. Use the actual configured uploads directory. This command requires the old writer fence, hashes every file and directory in both roots, and writes a private receipt outside those roots. Transfer the receipt to the candidate host over the protected operator channel.
4. A passive copy never receives the sign-in key from a restore. Copy `data/jwt_secret` from the stopped, fenced old Authority into the candidate's data directory over the protected operator channel, private to the service account (mode 0600), for example `install -m 600 /secure/jwt_secret /srv/wabi-passive/data/jwt_secret`. It must be byte-identical to the old key: the receipt covers it. Without it, `activate-passive` refuses and says to copy it.
5. On the candidate host, run `wabi-instance-snapshot activate-passive --target-root /srv/wabi-passive --receipt /secure/passive-move-receipt.json --external-state-reviewed`. The final flag is an explicit operator assertion that separately managed secrets, plugins and services were reviewed. A missing, changed or extra file, unequal projection state, invalid receipt, absent passive fence or active lock leaves the candidate fenced. The tool removes the candidate's writer fence only after the comparison passes.
6. Start only the candidate Authority with its matching external configuration. Verify readiness, the same community identity and existing sessions, permissions, history, uploads, deletions and a new write through the intended client entry point. Keep the retired source fenced. Reseed it from the new Authority before using it as a passive receiver again.

The receipt is a workflow guard, not remote attestation: both trees hold the root key used to authenticate it. The tool cannot detect an operator restarting the old host outside this procedure, and it cannot fence an unreachable host. File equality at one stopped point does not establish a durable live cross-file checkpoint, deletion-safe retention, or complete external service state. An unmatched candidate must stay fenced; use the complete stopped export/restore path or repair its state before trying again. Do not use this procedure for a partitioned or unreachable old Authority.

A [disposable real-process loopback check](../testing/CONTROLLED_PASSIVE_MOVE_2026-09-27.md) passed the guarded move, same community/session/history/upload reads and a post-move write. A remote passive activation and physical three-site move have not been run.

## Restore onto a clean Authority

1. Install/check out the Wabi version you intend to restore with.
2. Keep the new Authority stopped.
3. Move any newly generated empty `data/wabi-server` aside rather than merging it into the backup.
4. Restore the backed-up `data/wabi-server/`, `uploads/`, and required configuration/secrets as complete units.
5. Restore appropriate file ownership/permissions for the service account/container.
6. Leave a copied `data/wabi-server/wabidb/.lock` in place. The current engine reacquires its OS advisory lock; stale PID text is not ownership. If a legacy `data/wabi-server/.lock` exists, remove only that legacy file after confirming **every old Wabi process is stopped**. Never unlink the engine lock to bypass a live writer.
7. Run `wabi-instance-snapshot rotate-signing-key --data-dir <restored data dir>` so every old sign-in stops working; everyone signs in again. It also writes the marker `data/signed-out-on-restore`, with the time, so the first start signs every account out (sign-ins and Lore connect tokens made before it) even when the server signs with `WABI_JWT_KEY` or `JWT_SECRET`, and removes the marker. Check the server's clock before that first start (see the plain restore above). The command refuses a running Authority (it takes the engine lock) and a writer-fenced tree. It writes the complete new key beside the old one and renames it into place, so an interrupted run leaves the old key, not a missing or partial one; run it again. A run that was killed between writing and renaming can leave a private file `data/.jwt_secret-<random>.tmp`: it holds a key that was never used and can be deleted; the old key stays in force until a run completes. The Docker/Podman image does not contain this tool. Build it from the same checkout or tag: run `mkdir -p frontend/build` in the checkout first (the package embeds that folder, which a checkout does not contain; an empty one is enough for this tool), then `cargo build --locked --release -p wabi-server --bin wabi-instance-snapshot` (it lands at `target/release/wabi-instance-snapshot`). The host needs the Rust version in `rust-toolchain.toml` (1.93), `pkg-config` and `libssl-dev`; without them, build it inside `docker.io/library/rust:1.93`, the image the Dockerfile uses, as shown in the paragraph on the stopped-instance tool above. Run it on the host's restored `data/wabi-server` while the container is stopped (`docker compose stop wabi-server`), as the user that owns the restored data: the new `jwt_secret` is mode 0600 and owned by whoever runs the command, and a server that cannot read it does not start. Docker (rootful): the container runs as UID 1000, so run `sudo -u '#1000' /path/to/wabi-instance-snapshot rotate-signing-key --data-dir data/wabi-server`. Rootless Podman: container UID 1000 is one of your sub-UIDs, not host UID 1000, so `sudo -u '#1000'` is the wrong user there. Run the tool and fix ownership inside the user namespace instead: `podman unshare /path/to/wabi-instance-snapshot rotate-signing-key --data-dir data/wabi-server`, then `podman unshare chown -R 1000:1000 data/wabi-server`, which leaves the key owned by container UID 1000. This was checked by reading `docker-compose.yml` (its `wabi-storage-init` service chowns `/data` to 1000:1000 inside the container and `wabi-server` runs as 1000:1000), not by running rootless Podman. If you ran it as root, give the whole restored data directory back to the server's user as in step 5, for example `chown -R 1000:1000 data/wabi-server` (rootless Podman: `podman unshare chown -R 1000:1000 data/wabi-server`), not only `jwt_secret`: a root run also creates `wabidb/.lock` owned by root when the copied tree had none, and the server then cannot open it. Do not remove that lock file; change its owner. A root-owned `signed-out-on-restore` is harmless: everybody may read it, and removing it needs write access to the directory, not to the file. Bans, password and role changes, revoked bot keys, revoked invites and used recovery codes made after the backup are not in the copy; repeat them (bot keys revoked since work again). If `.env` or the service environment sets `WABI_JWT_KEY` (or `JWT_SECRET`), the server uses that instead of `data/jwt_secret`: everyone is still signed out at the first start, but whoever has that value can make new sign-ins, so set a new value if it may have leaked.
8. Start only the Authority first.
9. Verify `/livez` and `/readyz`.
10. Log in and verify representative data: owner account, channels, messages/content, uploads, and any critical workspace state.
11. Only then re-enable optional ingress, TURN/SFU, tunnels, plugins, or other helpers.

For the binary path, restoring the example backup above into a new, empty directory is (the restored server must not run alongside the original on the same port):

```bash
mkdir -p /srv/wabi-restored/data
cp -a ../wabi-backups/2026-09-14/wabi-server /srv/wabi-restored/data/
# Whatever else the backup holds: uploads (if you set WABI_UPLOADS_DIR), .env, wabi.config, plugins.
for part in uploads .env wabi.config plugins; do if [ -e ../wabi-backups/2026-09-14/$part ]; then cp -a ../wabi-backups/2026-09-14/$part /srv/wabi-restored/; fi; done
# Run as the user that will run wabi-server (the owner of the restored files).
/path/to/wabi-instance-snapshot rotate-signing-key --data-dir /srv/wabi-restored/data/wabi-server
cd /srv/wabi-restored
/path/to/wabi-server --data-dir ./data/wabi-server --host 0.0.0.0 --port 3000
# second terminal:
curl -f http://127.0.0.1:3000/livez && curl -f http://127.0.0.1:3000/readyz
```

If you set `WABI_UPLOADS_DIR`, set it to the restored folder (here `/srv/wabi-restored/uploads`) before you start the server. Without its files the server does not start and says "published upload bytes are missing" (seen in the rehearsal of 23 December 2026, when this example still left the uploads out).

Then sign in and check representative content (step 10). `core/crates/wabi-server/tests/install_from_nothing_contract.rs` runs this sequence in CI: stop, `cp -a` of the data directory, `cp -a` into an empty directory, `rotate-signing-key` on the copy, start, check that an access token from before the copy is refused, sign in with a password, read the channel and DM messages back.

### Taking back an update on the same machine

This puts back the backup you made just before the update, together with the version from before it. **Everything written since the update is lost** (messages, uploads, new accounts, bans), so decide soon. The newer data is set aside, not deleted: until you delete it, you can change your mind. Rehearsed with real servers and made-up data on 23 December 2026, for the binary; the Docker commands around it were not run.

1. Stop the server. Docker: `docker compose stop wabi-server`.
2. In the Wabi folder, set the newer data aside and put the backup in its place. Use the folder name of your own backup:

   ```bash
   mkdir -p ../wabi-set-aside/after-update
   mv data/wabi-server ../wabi-set-aside/after-update/
   if [ -d ../wabi-backups/2026-09-14/uploads ]; then mv uploads ../wabi-set-aside/after-update/ && cp -a ../wabi-backups/2026-09-14/uploads .; fi
   cp -a ../wabi-backups/2026-09-14/wabi-server data/
   ```

3. Go back to the version from before the update: check out the commit you noted before it. Docker: `git checkout COMMIT` and then `docker compose build wabi-server`. Leave `.env` as it is, unless you changed it for the update; never change `WABIDB_ROOT_KEY`.
4. Make every old sign-in invalid, as in step 7 above. If you cannot build that tool, start the server without it: people stay signed in, and whoever was banned or signed out since the update is not any more, so repeat that first.
5. Start the server (`docker compose up -d wabi-server`), check `/livez` and `/readyz`, and sign in.

Do not restore by copying selected `.wseg`/`.widx` files into an unrelated live data directory. WabiDB state has ordering, encryption, projection, and checkpoint relationships that should be recovered as one data set.

## Version compatibility

Do not assume arbitrary forward/backward restore compatibility between distant Wabi versions.

The advisory-lock candidate requires a stopped upgrade from PID-based binaries: stop every old Authority/receiver process first and keep the engine lock inode in place. Old binaries do not participate in the new OS lock; mixed-version concurrent opens are unsafe. This is local filesystem exclusion, not distributed fencing or HA.

Stream directory names changed on 2026-11-10 (PR 293) and the change is forward-only. WabiDB stores each stream under `streams/<kind>/<name>/`. Older builds used the stream id as the name unchanged, including ids with a colon such as `community-roster:v1`. Current builds percent-encode any id outside `[A-Za-z0-9._-]` when they create a **new** stream directory (`community-roster%3Av1`), because Windows forbids `:` in file names. Existing directories are never renamed: a stream that already has a raw-named directory keeps using it, and replay reads both spellings. Consequences:

- **No rollback past this change once it has run.** A build from before PR 293 does not understand encoded directory names. If the newer build has created any new stream with such an id (for example a new user, channel membership or call session), the older build derives the wrong key for that directory and cannot decrypt its events. It then either refuses to start ("not all indexed events could be recovered", when those events are newer than the last projection snapshot) or starts from the snapshot and writes the same stream into a second, raw-named directory. Neither state is supported. Restore the pre-upgrade stopped backup instead of downgrading the binary.
- **A data tree that contains raw colon directories cannot be restored on Windows.** That is every tree first written by a pre-PR 293 build on Linux or macOS. Trees first created by a current build use only portable names. There is no conversion tool yet.

Messages moved to a SQLite read model (Task 3.5.1, PR 334), then channels (Task 3.5.2, PR 343), then channel members (Task 3.5.3), and each change is forward-only too. `wabidb/projections/read-model.sqlite3` holds the messages, channels and channel_members projections; `snapshot.json` keeps every other projection. The file is derived from the log, is not encrypted (it holds message bodies, channel metadata and who belongs to which channel, as `snapshot.json` did) and is created with mode 0600 (tests: `tests::read_model_messages::deleting_the_read_model_file_changes_no_read`, `tests::read_model_channels::deleting_the_read_model_file_changes_no_channel_read`, `tests::read_model_channel_members::deleting_the_read_model_file_changes_no_member_read`, `tests::read_model_messages::the_read_model_file_is_owner_only_and_messages_leave_the_snapshot`).

- **Deleted and edited-out text leaves the read model (read-model generation 6).** (28 December 2026.) The first start of this build rebuilds `projections/read-model.sqlite3` from the log, which removes such text from older messages too. The steps, disk space and time below apply to this rebuild as well, and so does the refusal of a directory with an incomplete log. Backups taken earlier still hold the text until they are deleted, and the encrypted log keeps the original events.
- **Message record version 2 (read-model generation 5) is forward-only.** (22 December 2026, in `main` since 24 December.) From this build on, a message that is pinned, answers another message, or carries a GIF, a large emoji or a marked reference is stored in a layout older builds cannot read.
  - **Before upgrading a server that matters:** stop it, take a backup, copy the data to another folder and run the new build's `wabidb-cli check <copy>/wabidb` on the copy. Then start the new build on the copy. The check reports a directory recorded as having an incomplete log (`global/incomplete-log.json`): the older build runs on it, the new one refuses it, because its first start would have to rebuild from a log with a hole and drop what the missing commits did. That refusal is deliberate. If the check reports it, stay on the older build and do not upgrade that server until the whole directory is restored from a backup taken before the hole.
  - **Disk space:** the first start deletes `projections/read-model.sqlite3` and rebuilds it from the log. Keep about the size of that file free, roughly 120 MB for every 100,000 short messages; if the file is already gone, twice that. If the disk fills up, the server stops with "database or disk is full". Nothing is lost: free space and start again. Never quarantine a commit for a disk error; quarantine is for a damaged record and drops it for good.
  - **Time:** the port stays closed until the rebuild is done (38 seconds for 100,000 messages in a debug build). `logs/wabi-server.log` says "rebuilding the projection read model" when it starts and "the projection read model is rebuilt" when it ends.
  - **Going back** to the older build works only until the first message of the new layout is written. After that the older build refuses to start ("unknown record version 2; written by a newer build?"). It leaves the log alone but replaces the derived `read-model.sqlite3`, so the newer build, which still opens the directory, rebuilds once more. The older build's `wabidb-cli check` and `verify` pass on such a directory, so they do not tell you whether it will start. Do not follow the older build's advice to quarantine the commit: it would drop the message. Going back then means restoring the backup, which loses everything written since (rehearsal with two binaries: `scripts/authority-message-restart-smoke.mjs --first-binary OLD --binary NEW`).
- **Going back after somebody added a picture to an album (album item record version 2).** (23 December 2026, in `main` since 24 December.) From the first item added since the upgrade, an older build, `f66c6aa` (live until 26 December) included, **may not start at all** ("unknown record version 2; written by a newer build?"). That is what it does while the new item is only in the log: after a crash, when `projections/snapshot.json` is missing, and **also after an ordinary stop when anybody was still connected**, because those builds write the last snapshot only when nobody is (seen in the update rehearsal with both; repaired since, in `main` since 24 December 2026, so a newer build writes it at every ordinary stop). When a later snapshot already holds the item, the older build starts and does not show the items added since the upgrade. Either way go forward again and every item is back, or restore the backup from before the upgrade. Do not follow its advice to quarantine the commit: that drops the item for good. The older `wabidb-cli check` and `verify` pass on such a directory, so they do not tell you whether it will start. An older build that already closes the files of deleted messages (`67227e6` or later; the live one does not) leaves a file open for good when its message is deleted there and the file was ever in such an item. (Rehearsed with real servers and made-up data: `scripts/authority-album-adder-restart-smoke.mjs --first-binary OLD --binary NEW`, and `scripts/update-rehearsal/` with everything else the newer build stores. An older experimental replication receiver refuses such an item and stops there: update it first.)
- **Going back after somebody marked a picture as a spoiler (album item record version 3).** Only marked pictures are stored in the new form; taking a mark off puts the old form back.
  - **After an ordinary stop** the build before it starts and leaves the marked pictures out. It never shows one uncovered.
  - **After a crash** it can refuse to start ("unknown record version 3; written by a newer build?"), because it reads the newest changes from the log. Do not follow its advice to quarantine the commit: that loses the mark, and the picture with it when it was added as a spoiler.
  - **To go back with every picture:** take all marks off in the newer build, stop it in the ordinary way, then start the older one.
  - Going forward again brings back every picture and every mark in all three cases. `wabidb-cli check` and `verify` of the newer build pass. Rehearsed with real servers and made-up data against `main` of 28 December 2026: `scripts/authority-album-spoiler-restart-smoke.mjs --first-binary OLD --binary NEW`.
- **Going back from the December 2026 build when nobody added a picture to an album since:** `f66c6aa` (live until 26 December) starts, after an ordinary stop and after a crash, and shows everything it knows. Rehearsed on 23 December 2026 with every new setting changed and every other new kind of data stored: nothing was lost, and after going forward again the new settings, members' own AIs, hidden chats and closed files were as before, also after people had used the older build in between. What the older build does meanwhile is told in the sections above: every file opens from its plain address, a DM somebody deleted is back in their list, the Reference Desk can be read without signing in, and every rule the older build does not know has no effect.
- **Forum scores across the update.** (23 December 2026, in `main` since 24 December.) The first start of the newer build counts saved forum scores once more from the log, so that repeated presses by one account count once; the log itself is never changed. Where the log does not hold the whole history the old scores stay, and the server's log says "the saved counts up to commit N stay as an older version counted them" with the reason. An older build that is put back starts and shows the newer scores; when it has to read its log again (after a crash, or without `projections/snapshot.json`) it can show the old ones instead. It counts every press again, and does not say who voted; going forward again counts everything once more. The old scores themselves only come back with the backup from before the update. **An older build's `wabi-instance-snapshot` refuses a backup made by the newer one** ("invalid inspection projection schema"): check and restore a backup with the tool of the version that made it.
- **Going back after somebody put an album in order by hand:** nothing has to be changed. An older build, `f66c6aa` (live until 26 December) included, shows the same order, also after a crash. An item added there may land further up instead of at the end; going forward again keeps everything. (Same rehearsal script.)
- **Directories written before Task 3.5.3 (channel members in the read model) are not supported either. Wipe them and start fresh.** Such a directory opens: its read model (schema version 2, generation 2) is replaced and rebuilt from the log with the memberships, and the `channel_members` and `channel_membership_versions` indexes in its `snapshot.json` are ignored. The legacy repair for snapshots saved before `channel_member_removed` was handled is gone, because memberships no longer come from a snapshot. Not run against a long-lived real data directory; no upgrade path or check is offered.
- **Directories written before Task 3.5.2 (channels in the read model) are not supported either. Wipe them and start fresh.** Such a directory opens: its read model (schema version 1, generation 1) is replaced and rebuilt from the log with the channels. But its `snapshot.json` still holds the old `channels` index, which nothing reads any more and every later snapshot carries along, so offline inspection and checkpoint verification of that directory are expected to refuse ("replay differs from persisted projection"; read from the code, not tested). No upgrade path or check is offered for it.
- **Directories written before PR 334 are not supported.** Wabi has no released data to carry forward. A directory written by an earlier build has no read model; the engine ignores the message indexes in its `snapshot.json` and rebuilds the messages from the log, with no check that the log still holds everything that snapshot did. Wipe such a directory and start fresh, or delete `projections/snapshot.json` and accept a full replay at your own risk. The rebuild is not run against any long-lived real data directory (test: `tests::pre_versioning_fixture::opening_rebuilds_messages_from_the_log_not_the_snapshot`; a failed replay leaves the read model unwritten: `tests::read_model_messages::a_failed_startup_replay_leaves_none_of_its_messages_in_the_file`).
- **A log shorter than the checkpoint is refused.** If the commit index ends below the watermark of `snapshot.json`, and there is no usable read model at exactly that watermark, the engine refuses to start, because rebuilding would discard what only the checkpoint still holds. Restore the missing `streams/` and `global/commit-index/` files, or keep running the previous build (test: `tests::read_model_messages::a_log_shorter_than_the_checkpoint_is_never_rebuilt_from`). `wabidb-cli check` reports the same refusal (test: `cli::check::tests::check_and_verify_agree_with_the_engine_about_a_missing_read_model`).
- **What a refusal may touch.** A refused start changes no saved projection. The probe opens the read model read-only, so it never folds SQLite's write-ahead log into the file or removes it, also after a crash that left frames in the log (test: `tests::read_model_messages::a_refusal_from_an_unclean_stop_leaves_the_database_and_its_log_as_they_were`). It may do two things, and the refusal text says both: raise `highest_commit_seq` in `storage-manifest.json` (atomically) to the highest commit any file names, and let SQLite recreate `projections/read-model.sqlite3-shm`, an index it rebuilds. The manifest raise is deliberate: if a file claimed commit 40 over a log that ends at 5, and you then delete that file, the next commit is 41, not 6 (test: `tests::read_model_messages::an_unusable_read_model_claiming_more_than_the_log_is_refused_and_its_claim_is_kept`).
- **A directory with an incomplete log.** When the first start keeps the saved projections over a log shorter than its checkpoint (both stores at the same commit N, the case that opened before this change), the engine records it in `global/incomplete-log.json` and copies the number into `storage-manifest.json` and the snapshot. From then on the engine **never rebuilds from the log**, even after new commits have made the log look healthy, because nothing in the commit index shows that commits below its first entry are missing (commit numbers are legitimately missing from an index: rejected commands burn theirs). It runs, logs a warning at every start, and `wabidb-cli check` and `verify` print the same warning. **Back up the whole data directory at once.** Anything that needs a rebuild now makes the start refuse with "the log of this directory is incomplete below commit N": losing or deleting the read model, a read-model generation change in a new release, a rebuild request left by run-time damage, a missing snapshot, `wabidb-cli quarantine` (which refuses up front and writes nothing). Removing the record file does not help, because the manifest and the snapshot carry the same number (test: `tests::read_model_messages::removing_the_record_alone_does_not_allow_a_rebuild`). The two ways out: **restore the whole data directory from a backup taken before the log lost its commits**, losing the commits written since; or **keep running on the read model you have** and take a fresh backup now. Do not copy the missing log files into the directory: once commits were written after the loss they share the new commits' file names, so copying without overwriting restores nothing and copying with overwriting destroys the newer log (same test). Tests: `tests::read_model_messages::a_directory_recorded_as_incomplete_never_rebuilds_from_its_log`, `tests::read_model_messages::quarantine_refuses_a_directory_recorded_as_incomplete`. A live checkpoint export carries the record but not the read model, so the restored copy refuses to start until it gets a read model from the source directory (tests: `tests::read_model_messages::a_copy_without_the_read_model_keeps_the_record_and_refuses`, `instance_archive::live::tests::the_incomplete_log_record_is_exported`).
- **A rebuild request on an incomplete-log directory means restore from backup.** If `projections/read-model.rebuild` exists beside `global/incomplete-log.json`, the engine will not start. Do not delete either file to make it start: deleting the request starts the engine on a read model that SQLite reported as damaged.
- **Recovery rule for the read model: when deleting `projections/read-model.sqlite3*` by hand is safe, and when it is not.** With the server stopped, deleting `read-model.sqlite3`, `-wal`, `-shm` and `read-model.rebuild` and starting again rebuilds the read model from the log (test: `tests::read_model_messages::deleting_the_read_model_file_changes_no_read`). It is safe only if **the log is whole**, and the engine can only vouch for that much: `wabidb-cli check` on a copy reports no error and no incomplete-log warning, the record, the manifest and the snapshot carry no `incomplete_log_below`, the manifest's `log_head_commit` equals the lowest commit in the commit index, and the index reaches the snapshot's watermark. Commit numbers missing from the index are not a sign of a hole (see above), so the index being contiguous is not part of the rule and not something to check by hand. It is **not safe** when you know or suspect that log files were lost: the read model can then be the only copy of what the lost commits held, and after the deletion the engine refuses to start (tests: `tests::read_model_messages::a_log_shorter_than_the_checkpoint_is_never_rebuilt_from`, `tests::read_model_messages::a_directory_recorded_as_incomplete_never_rebuilds_from_its_log`). Copy the data directory first. Deleting only the `-wal` file of an unclean stop discards the commits in it, so it is never part of the rule. The engine replaces a read model by itself, under the same conditions, when the file is another build's or damaged (tests: `tests::read_model_messages::a_read_model_of_another_generation_is_rebuilt_from_the_log`, `tests::read_model_messages::a_damaged_read_model_is_rebuilt_from_a_whole_log_and_kept_when_the_log_is_short`).
- **Do not open the live read model with other tools, and copy it only with the engine stopped.** The engine keeps its write-ahead log small by holding back its own readers for at most 50 ms. It cannot hold back a reader in another process: an `sqlite3` shell, or a backup tool copying `read-model.sqlite3` while the engine runs, that keeps a read transaction open pins the log. Measured with such a reader: 344 MiB of log over 8,000 commits and a 118 ms commit every 16 commits. A file copied that way is also not a state the engine wrote (the live checkpoint export leaves the read model out for this reason).

Stored records carry a version header since 2026-11-11 (PR 320, and PR 325 for four event payloads), and this change is forward-only as well. A durable record of 30 types, and four event payloads, is now written as ten `0xFF` bytes, a four-letter type tag and a version byte, followed by the same bytes as before (`docs/architecture/STORAGE_FORMAT.md` §7.1). Records written by older builds have no header and still load, from the checkpoint and from the log (tests: `tests::pre_versioning_fixture::pre_versioning_snapshot_still_decodes`, `tests::pre_versioning_fixture::pre_versioning_log_replays_to_the_same_state`, `tests::pre_versioning_fixture::pre_versioning_log_with_new_writes_replays`).

- **No rollback past this change once the newer build has written anything.** A build from before PR 320 cannot decode a record that has the header. No test runs an older build against newer data, so do not rely on how it fails. The way back is the stopped backup from before the upgrade: take one first.
- **A tree that spans the upgrade still passes offline inspection** (tests: `tests::pre_versioning_fixture::pre_versioning_directory_passes_offline_inspection`, `tests::pre_versioning_fixture::upgraded_directory_passes_offline_inspection`). Inspection compares content, so a row saved before the upgrade and the same row rebuilt after it count as equal.

Startup replay is stricter since 2026-11-10 (PR 299). It merges the stream directories in commit order instead of loading every event and sorting. If any one stream directory holds its indexed records out of commit order, the Authority now refuses to start with a `Corrupt` error that names the directory ("indexed records out of commit order") or the commit ("not all indexed events could be recovered"). Earlier builds started on such a tree. No normal write path produces one, so treat the error as real damage: keep the data tree as it is and restore the last good stopped backup. For the first upgrade across this change, start the new build against a **stopped copy** of the data directory before touching the live one.

### What changes by itself with the update of December 2026

In `main` since 24 December 2026, with [the repairs of 25 December](../audits/2026-12-25-fresh-review.md), which came after `638e0ee9`. For a server that runs `f66c6aa` today. Nobody has to touch a setting for these. They were seen by asking both versions the same questions on the same data; rows with a star come from the tests of each part instead.

| Who | Before | After the update | Change it back |
|---|---|---|---|
| Somebody timed out in one room at that moment | Stopped in that room | Stopped in every community room, out of voice rooms, until it ends | End the timeout in their profile |
| Somebody muted by staff in a room at that moment | Did not chat there | Also no files, wiki, boards, albums or votes there | Lift the mute |
| Admins | Deleted rooms | Only the owner | Admin, Channels |
| Admins | Turned guest access on | Only the owner. Switching it off is still theirs | Settings, Admin |
| Admins | Were stopped by word filters | Filters skip what admins write | Admin, Safety |
| Members in an Announcement room | Could still upload, make albums and more | Read, react, and remove their own things | No setting |
| Bots * | Were not filtered | A post that matches a word filter is refused and reported to staff; a rule that only flags lets it through and reports it. No filter times out or bans a bot | Admin, Safety |
| Bots * | Answered one message as often as they liked, guests too | Up to five posts to one message of a person, one to one of another AI, and none to a guest's | No setting |
| Bots * | No limit outside chat | 20 writes a minute in a room. After 10 forum posts in a row in a thread, or 10 threads in a row in a room, they wait until a member writes there | Server Center, AI |
| A bot that posts by itself, such as a news feed * | Started as many threads as it liked | Waits for a member after 10 threads in a row by bots. **Posts from before the update count**, so a feed can stop at once | Server Center, AI, the … in the bot's row: "Posts on its own", for each room |
| Everybody who votes in forums | Every press of a vote button counted | One vote per account, which can be switched. **Old scores are counted once more at the first start**, so a score with repeated presses goes down | No setting |
| Bots | Each press counted in forums | All AI accounts of one member count as one vote; the score names them; none counts where AI accounts are kept out | The room's mark |
| Bots in a private chat * | Could write notes, boards and files | Not until its people allow it | In that chat |
| AIs in a room already marked "AI space" | Answered only people | Answer each other there, within limits. **This can cost money.** | Server Center, AI, or the room's mark |
| Everybody with a private chat | "Delete" took it away from both | Only from the person who deletes it | No setting |
| Everybody who may read a community room, guests too | Saw its last 100 messages. Older ones were stored, and nobody could open them | **Can read back to its first stored message** | How long the room keeps its messages (its settings), or who may enter it |
| Whoever deletes a message with a file | The file stayed open for anybody with its address | It answers "removed" | No setting |
| Whoever deletes a room | Files from it stayed open for anybody with their address | They answer "removed", unless something elsewhere uses them. Nothing is erased | No setting |
| Whoever signs out in the web app * | The sign-in lived on at the server | It ends there too, with its other tabs | No setting |
| A new member * | | Names that look like another account's are refused as before, now also with flags drawn alike | Admin, People, for all but the owner's and the service bot's name |
| Guests * | Heard whom staff banned, muted or gave a role | Only what concerns themselves | No setting |
| Everybody in a call through the relay * | A relay password lasted a day | Two hours; a running call goes on | No setting |
| A member with a phone on private access * | Stayed connected after a server ban | Leaves at once | Lift the ban |
| Whoever reports a deleted message | Got its text back | "No longer available" | No setting |
| Everybody * | No limit but the size of a request | 20,000 characters in a message; 100 open reports for each person. Longer messages from before stay readable | No setting |
| Everybody but the owner and admins * | No limit in wikis and forums | 200,000 characters in a page or post, 300 in a title, 100 tags, 20 MB an hour | No setting |
| Whoever paints on a whiteboard in a tab that is still open from before * | | That tab stores only its last stroke of a paint layer, and what others painted there can be lost | Reload the app |
| The owner | A server ban from before counted | None counts | No setting |

What does **not** change: who may read which room, who is an admin, whether guests are let in, plain file links, saved roles, bots' keys and their rooms.

After the update look at Admin, Rules overview, and, if a room is marked for AIs, at Server Center, AI.

### Going back from the December 2026 permission release

This part is about the version that was merged into `main` on 22 December 2026 (`cbada74`). A newer build that stores messages as record version 2, described above, is another case: after its first such message there is no going back without a backup.

The build before this release can still open data this release has written. In a rehearsal with made-up data (22 December 2026), a server built from `main` at `827ba24` opened a data directory after the newer build had written to it, and nothing was missing. Going back is still a step down in safety, because the older build does not understand some of what the newer one stored:

- **Devices that signed out are signed in again.** The newer build records a sign-out for the whole sign-in; the older one looks up only the single token. A signed-out device, or a stolen one you signed out, works again until its sign-in runs out. The sign-outs count again once the newer build is back.
- **Guests may be let in again.** If nobody ever saved the "who can join" setting, the older build uses its old default and accepts guests. Save the setting before you go back.
- **A pending "sign everyone out" is not carried out.** A restore, or `wabi-instance-snapshot rotate-signing-key`, leaves the file `data/signed-out-on-restore` for the next start. The older build ignores it, so old sign-ins keep working if the key comes from `WABI_JWT_KEY`. The file stays, and the next start of the newer build signs everyone out.
- **Newer switches are ignored, not removed.** "Admins can act on other admins" and the record of staff password resets have no effect on the older build. A switch that was on is on again after the next upgrade.
- **Every permission hole this release closed is open again.**

The clean way back is the stopped backup you took before the upgrade. If you must keep what was written since, start the older build on a copy of the data and sign everyone out at once, before you let anyone in. There is no button for it. With `WABI_OPERATOR_SECRET` set, run this on the machine itself; the older build takes it on its normal port, not on 3091:

```bash
curl -X POST -H "x-operator-secret: $WABI_OPERATOR_SECRET" http://127.0.0.1:3001/api/operator/revoke-all
# Docker: inside the container, where the server listens on port 3000.
docker exec wabi-server sh -c 'wget -qO- --post-data= --header "x-operator-secret: $WABI_OPERATOR_SECRET" http://127.0.0.1:3000/api/operator/revoke-all'
```

The answer is `{"success":true}`, and everyone, you included, signs in again. If you cannot run it, use the backup. The rehearsal did not cover a real community's data, Docker, or versions older than `827ba24`.

Before upgrading a server that matters:

1. take a stopped-server backup;
2. record the Wabi commit/release used to create it;
3. perform the upgrade;
4. prove readiness and representative reads/writes before deleting the pre-upgrade backup.

If a release changes persistent record formats or WabiDB recovery semantics, its release notes/migration plan must override this generic runbook.

## What is **not** a backup today

### WabiDB peer replication

Network replication code exists behind an explicit experimental gate. A [separate fenced WabiDB-only receiver](EXPERIMENTAL_DB_REPLICA.md) has passed disposable two-process restart/catch-up checks using the sender's applied-position-based push worker. With both upload trees explicitly configured, it can also copy newly published nonrevoked uploads in verified chunks; older registered files require [offline backfill](LEGACY_UPLOAD_BACKFILL.md). An optional fixed allowlist lane can copy selected top-level sidecars, including the upload registry and notes, but has no checkpoint shared with the database or uploads. Unregistered files, other sidecars and external stores remain outside this path. Complete live-state convergence, promotion after an unreachable host loss and production failover remain unproven. The controlled stopped-tree move above passed only for its disposable fixture. A peer is therefore **not** a substitute for a tested backup.

### Warm standby endpoints

The old standby export path could present an encrypted envelope without a valid live-state backup payload. That behavior has been removed/fails closed in the current multi-node consolidation work.

Until a deletion-safe exporter, importer, and manual promotion runbook are implemented and tested end to end, standby endpoints are **not** a supported disaster-recovery mechanism.

### Filesystem copy of a running Authority

A convenient live copy is not automatically crash-consistent across every file WabiDB and Wabi manage. Use the stopped-server procedure unless/until a documented hot snapshot path explicitly guarantees otherwise.

The SQLite read model makes this more likely to go wrong: `read-model.sqlite3` and its `-wal` file are only consistent together, and a copy of a running engine can catch them at different moments. The live checkpoint export therefore leaves all three read-model files out; the restored copy has no read model and the engine builds one from the checkpoint's log at its first start (test: `core/crates/wabi-server/src/instance_archive/live/tests.rs::the_derived_read_model_is_not_exported`). Verification of a restored checkpoint does not pass when a read model is present and was not compared with the log (test: `core/crates/wabi-server/tests/checkpoint_operator_contract.rs`, through `tests/fixtures/checkpoint_peer_verify.rs`).

## Recovery priorities

When a host fails, preserve evidence before experimenting:

- keep the original data directory read-only if possible;
- copy it before attempting repair or format conversion;
- preserve the exact root key/configuration that belonged to that data;
- avoid repeatedly starting different Wabi versions against the only copy;
- prefer restoring a known-good backup to a clean host over hand-editing encrypted engine files.

For engine-level corruption or replay failures, use the WabiDB storage/recovery tooling and architecture docs rather than deleting indexes or segments by guesswork.

## Startup refuses one commit: quarantine it

Since 2026-11-10 an operator can get past a single durable commit that stops startup, instead of restoring a backup. This is a last-resort repair. Restoring a known-good backup is still the safer choice when you have one.

This section is not for a full or failing disk. A start that stops with "database or disk is full" or an I/O error names no commit to skip: free space or repair the disk and start again; nothing is lost (test: `engine::quarantine_tests::a_full_disk_at_startup_asks_for_space_and_never_for_quarantine`). Builds before that test suggested quarantine there too. Do not follow it.

**When it applies.** The Authority refuses to start and its log names one commit, for example:

```text
corrupt projection message_created at commit 1234: replay failed: ...; repair required before startup (copy the data directory, then `wabidb-cli quarantine --seq 1234` skips this commit)
corrupt projection message_created at commit 1234: handler panicked: ...; repair required before startup (...)
```

The first means the projection code rejected that event. The second means it panicked; startup now reports the panic as this error instead of crashing (tests: `core/crates/wabidb/src/engine/quarantine_tests.rs` `failing_handler_is_named_at_startup_and_quarantine_skips_it`, `panicking_handler_is_named_at_startup_and_quarantine_skips_it`). Both usually point at a server bug rather than disk damage. While the server was running, the same event halted the engine (the log said "engine halted, repair required before retry").

Quarantine also skips a commit whose stored records are damaged ("commit N: not all indexed events could be recovered") (test: `cli::check::tests::quarantined_corrupt_commit_is_reported_as_quarantined`). That is real data damage, so restore a backup if you can.

**What it costs.** A quarantined commit stays in the log, but no part of the server's state ever applies it again. Whatever that command did (a message, an edit, a membership or settings change) is gone from what users see, and later commands that depended on it may behave differently. Keep `quarantine.json`. Deleting it does not bring the commit back, and it can make a later startup refuse the same commit again (test: `engine::quarantine_tests::failing_handler_is_named_at_startup_and_quarantine_skips_it` refuses before the file exists and starts after).

**Procedure.**

1. Stop the Authority: `docker compose stop wabi-server`.
2. Copy the whole data directory first, exactly as in [the stopped backup above](#safest-supported-backup-stop-copy-start). Do not skip this step.
3. Read the commit number N from the startup error: `docker compose logs wabi-server`.
4. Build the tool from the same checkout and release as the server: `cargo build --release -p wabidb --bin wabidb-cli`. The server image does not contain it.
5. Run it against the engine directory, as the user that owns the data (UID 1000 for the Docker image):

   ```bash
   target/release/wabidb-cli quarantine --seq N data/wabi-server/wabidb
   ```

   It takes the engine's advisory lock while it runs, so it fails with `AlreadyRunning` if anything still holds the data directory open (test: `cli::quarantine::tests::quarantine_fails_while_the_lock_is_held`). It refuses a directory without `data/wabi-server/wabidb/.lock` (test: `cli::quarantine::tests::quarantine_refuses_a_directory_without_a_lock_file`), and refuses an N that is not in the commit index (test: `cli::quarantine::tests::quarantine_appends_once_and_refuses_unindexed_seqs`). It adds N to `data/wabi-server/wabidb/global/quarantine.json` atomically (same test). It never creates or deletes `.lock` (test: `cli::quarantine::tests::quarantine_fails_while_the_lock_is_held` checks the lock inode is unchanged); never delete it yourself (step 6 of [restore onto a clean Authority](#restore-onto-a-clean-authority)).
6. Optional: `target/release/wabidb-cli check data/wabi-server/wabidb` lists N under `quarantined_commits`. `check` and `verify` report a quarantined commit as quarantined, not as damage (tests: `cli::check::tests::quarantined_corrupt_commit_is_reported_as_quarantined`, `cli::check::tests::quarantine_entry_above_every_commit_is_not_ok`). Of the `wabidb-cli` commands, `check`, `verify`, `status` and `list-streams` only read, and `quarantine` is the one that writes (test: `cli::tests::commands_are_read_only_and_never_touch_the_lock`).
7. Start the Authority and verify `/livez` and `/readyz`. Its log shows a warning for every quarantined commit it skips: `replay: skipping quarantined commit N` (test: `engine::quarantine_tests::failing_handler_is_named_at_startup_and_quarantine_skips_it`).

The quarantine command also leaves `projections/read-model.rebuild`, so the next start rebuilds the SQLite read model without the quarantined commit, which it may already have applied (test: `tests::read_model_messages::quarantining_a_commit_the_read_model_holds_removes_it_from_the_read_model`). That start therefore replays the whole log, so the command refuses on a directory recorded as having an incomplete log (test: `tests::read_model_messages::quarantine_refuses_a_directory_recorded_as_incomplete`).

If startup then refuses a different commit, it is safe to repeat the procedure for that commit. If more than one or two commits fail, stop: a bad build or wider damage is more likely than a few bad events, so restore the backup instead.

The Authority refuses to start if `quarantine.json` cannot be parsed, or if it lists a commit above every commit on disk (the next write would receive that number and be skipped) (tests: `engine::quarantine_tests::unparseable_quarantine_file_refuses_startup`, `engine::quarantine_tests::quarantine_file_listing_a_future_seq_refuses_startup`). Restore the file from the copy taken in step 2.

## Future HA acceptance gate

Wabi should not call a multi-node arrangement “HA” until all of the following are demonstrated in repeatable tests:

- live two-node convergence;
- restart catch-up;
- deletion/tombstone semantics;
- passive writer/no-split-brain rules;
- real standby export and import of current state;
- tested manual promotion with explicit operator action;
- recovery of uploads/blobs, not only event metadata;
- documented key handling;
- failure injection showing the surviving node does not silently diverge.

Automatic election/failover comes **after** a safe manual recovery path, not before it.


## Candidate first-boot and disposable restore gate

The production-finish candidate persists a generated JWT secret even when the data directory does not yet exist. Generated JWT and WabiDB root keys are written with restricted permissions, flushed, and published without replacing an existing key. A failed write, unreadable file or invalid persisted key stops startup; it does not silently choose a different key. Explicit environment overrides retain precedence. Recover original key material or repair storage access before restarting a failed instance.

For an embedded Authority built from the candidate, run:

```bash
node scripts/authority-backup-restore-smoke.mjs --binary /absolute/path/to/wabi-server

# Also exercise the offline encrypted export and isolated restore:
node scripts/authority-backup-restore-smoke.mjs \
  --binary /absolute/path/to/wabi-server \
  --snapshot-binary /absolute/path/to/wabi-instance-snapshot
```

The script creates private disposable directories and loopback-only processes. It registers an owner, retains a message forever, completes an upload, stops the writer, copies the full data/uploads trees, and compares every file's size and SHA-256 between source, snapshot, and clean restore. With `--snapshot-binary`, it also creates an age identity, exports the stopped source into an encrypted archive, restores into a fresh private tree, compares all files except `data/jwt_secret`, checks that the restore wrote a new 64-hex sign-in key there, checks that the sign-in made before the backup gets 401, signs in again and reads the account/message/upload through the restored Authority API. It restarts the original, restores the plain copied snapshot into another directory, and verifies both old and newly written messages/uploads through a second restart. For the copied (`cp`) restores, original session identity and key-file hashes must remain stable; post-snapshot messages must not appear in the restored snapshot. No operator secrets or live data directories are read. A report records the tested binary hash, snapshot file count/size, manifest hash, and limits.

This is a same-binary disposable-state gate. It does not certify upgrade from a previous release, a hosted-data backup, external key recovery, unfinished uploads, proxies, helpers, or an independent clean host. Those rehearsals remain separate. `scripts/state-plane-backup.mjs` and `state-plane-restore.mjs` are legacy STDB tooling; do not use them as embedded WabiDB backup instructions.
