# Backup and Recovery

**Status:** canonical conservative runbook for the current single-Authority deployment.  
**Updated:** 2027-01-02

This document intentionally describes the boring recovery path that can be reasoned about today.

The [instance recovery inventory](../architecture/INSTANCE_RECOVERY_INVENTORY.md) maps known Authority state, external paths, and the consistency work required before a complete backup of a running server can be trusted.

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
| `data/wabi-server/` | The database (`wabidb/wabi.sqlite3`), settings, and the generated keys (root key, sign-in key) when no environment variables replace them |
| `data/wabi-server/uploads/` or explicitly configured `uploads/` | Default uploads are inside the data directory. Preserve the external path too when `WABI_UPLOADS_DIR=/app/uploads` is configured; bytes are not reconstructed from events |
| `.env` | Only if you use externally managed secrets/configuration; treat it as sensitive |
| `wabi.config` | Operator-friendly launch configuration when you use `scripts/launch.sh` |
| optional helper config/certs | TURN, reverse-proxy, tunnel, or other operator-managed files needed by your deployment |

**Keep the root key with the data.** It is the file `wabidb/root_key`, or `WABIDB_ROOT_KEY` when you set that; then keep it in a safe place of its own. The database can be read without it, but it is who your server is: see [the wrong root key](#the-wrong-root-key).

JWT material is also sensitive. Losing or changing it signs everybody out, nothing worse. Release builds refuse the known development JWT default and signing keys shorter than 32 bytes, including persisted files and legacy `JWT_SECRET` overrides. Configure a strong random `WABI_JWT_KEY` explicitly when upgrading such an installation; keys are never silently replaced. A signing-key change invalidates existing sessions. First-boot secret publication uses a permanent advisory publication lock and atomically publishes complete synced bytes, including on filesystems without hard-link support.

### The wrong root key

The apps of your members recognise the server by a key that is made from the root key, and take new addresses of the server only from the one they know. The root key is the file `wabidb/root_key` in the data folder, or the line `WABIDB_ROOT_KEY` in `.env`, which wins.

The database knows which key it belongs to. With another one Wabi does not start, says where the key came from, and changes nothing. It never prints a key.

- **The key came from `.env`:** if the line was added or changed, put the old value back, or take the line out if the server used its own file before.
- **The key came from the file:** put the `root_key` that belongs to this data back; it is in every full backup.
- **The right key is lost for good:** copy the whole data folder, then start once with [`WABIDB_ACCEPT_LOST_ROOT_KEY=yes`](#a-setting-for-one-start). Everything is still there: nothing in the database is locked with the key. From then on the data belongs to the new key; take the line out again. Apps that knew the server keep working at the addresses they have, but take no new ones from it: for them it is another server now.

### A setting for one start

Three settings are for one start only, when the server itself asks for them and there is no other copy: `WABIDB_ACCEPT_LOST_ROOT_KEY=yes` (above), `WABIDB_ACCEPT_MISSING_CHANGES=yes` ([the move into one database](#the-move-into-one-database)) and `WABI_ACCEPT_LOST_UPLOADS=<how many>` ([lost files](#upload-registry-and-revocations)).

- **Docker:** a line in `.env`, then `docker compose up -d wabi-server`. Take the line out when the server has started.
- **The program:** in front of the command, `WABIDB_ACCEPT_MISSING_CHANGES=yes ./wabi-server …`. In PowerShell on Windows it is a line of its own, `$env:WABIDB_ACCEPT_MISSING_CHANGES='yes'`, and then the command in the same window.
- **The desktop app:** quit Wabi. Open a terminal, set it there, and start Wabi from that window: on Linux `WABIDB_ACCEPT_MISSING_CHANGES=yes wabi-desktop` (or the name of the AppImage), on a Mac `WABIDB_ACCEPT_MISSING_CHANGES=yes /Applications/Wabi.app/Contents/MacOS/wabi-desktop`, on Windows in PowerShell `$env:WABIDB_ACCEPT_MISSING_CHANGES='yes'` and then the full path of `wabi-desktop.exe`. It is gone when the window is closed.

### When the disk is full or fails

**Full:** Wabi refuses new messages and changes, and says so to whoever sends one, in Admin › Overview, on the screen of the server (`docker logs`) and in its log. Reading still works. Make room; it goes on by itself within a few seconds, without a restart. Everything that was confirmed as saved is there (test: `tests::store_flow::a_full_disk_saves_nothing_and_later_changes_work_again` in `core/crates/wabidb`).

**A disk that fails** while something is being saved is worse: nobody can say then what reached it. Wabi stops writing and asks for a restart, and the start finds out. Look at the disk before you go on.

### A damaged small file

*In `main` since 24 December 2026 (built 23 December 2026).*

Beside the database, small files in the data folder hold settings and lists. A damaged one is never written over without a copy and never switches something on. Admin › Rules overview names every damaged file to the owner and admins.

**These stop the start**, because starting without them would open something: `bots.json`, `server_center.json`, `channel_retention.json`, `e2ee_state.json` and `conversation_hidden.json` (these three only at the first start of a version since 31 December 2026, which brings them into the database), `node_registry.json`, `ai_connections.json`, `upload_registry.json`, `blacklist.txt` (a line that is not understood, or cut off at the end), `jwt_secret` (when it is empty or shorter than 32 characters) and `wabidb/root_key`. The message on the screen and in the log names the file, what it holds and what to do:

1. Copy the damaged file to a safe place.
2. Put the one from the newest backup in its place, best together with the rest of that backup.
3. Start again.

If there is no backup: removing `ai_connections.json` ends every AI connection and costs nothing else. Do not remove the others to get the server going. Without `server_center.json` closed rooms are open, without `channel_retention.json` at that first start messages are kept longer or shorter than was promised, without `e2ee_state.json` the devices and wrapped keys of the experimental encryption are gone, every private chat waits for encryption again and one that was encrypted can stop working, without `conversation_hidden.json` people see private chats that they had deleted, without `bots.json` no bot is known as one, and without `upload_registry.json` nobody knows whose a file is.

**A `jwt_secret` that lost only a part** and still has 32 characters or more cannot be told from another key: the server starts, everybody is signed out once and signs in again, and nothing opens (seen in the [update rehearsal](../plans/2026-12-24-update-rehearsal.md)). Put the whole one back from a backup, or keep the new one.

**These only allow something, so damaged means "not allowed"**, and the server starts: `volunteer_boosters.json` (boosting is off) and `bot_post_policy.json` (no bot writes without being asked). Setting the switch again starts a new file; the old one is kept as `<name>.damaged-<time>`.

**These begin anew**, and the damaged one is kept as `<name>.damaged-<time>`: `job_queue.json` and `web_push.json` (every device has to switch notifications on again).

**`admin_policies.json`:** nobody new can join, bots are paused and no setting can be saved. Put a backup back, or, as the owner, choose "Start again" in Admin › Rules overview. It asks for the password, keeps the damaged file, and sets every rule to its strictest value: joining closed, bots paused, nothing handed to admins. The server's name and pictures are empty. Then open again what you want.

**An empty `blacklist.txt`:** Wabi never writes one, so it does not know who was banned. It starts and lets in **only the owner**. Put a backup back. If nobody is banned, say so in one of two ways: the owner chooses "Nobody is banned" in Admin › Rules overview, or whoever runs the server writes one line that begins with `#` into the file, for example `# nobody is banned`, and restarts. To empty the list by hand, leave such a line in it.

**A file that is gone.** Wabi remembers in `seen_files.json` which of these files it has had: `admin_policies.json`, `ai_spaces.json`, `upload_links.json`, `voice_policies.json`, `voice_listen_only_speakers.json`, `blacklist.txt`, `server_center.json` and, until its content is in the database, `channel_retention.json`. When one of them is gone at a start, nothing it closed is opened ([`e2ee_state.json` and `conversation_hidden.json`](#encryption-and-deleted-private-chats-in-the-database) have rules of their own):

- The first six are put back as a file that cannot be read (an empty one for `blacklist.txt`), and what is said about a damaged one holds: `upload_links.json`, for example, then opens no plain link. If even that cannot be written, on a full disk for example, only the owner is let in, as below.
- Without `server_center.json` or `channel_retention.json` **only the owner is let in** and nobody can join. Stop the server, put the file back from a backup and start again. Or the owner closes the rooms and sets the times again, and then chooses "Go on without it" in Admin › Rules overview, which asks for the password.
- Meanwhile everybody else is told "come again later" (503), not that their sign-in is over. Members, their connected AI apps and guests go on with the same sign-in as soon as the wait ends. A sign-in whose own time runs out meanwhile, as a guest's does, is over all the same.
- While `channel_retention.json` is missing **no message is deleted for its age**, because a room that keeps everything would look like one that keeps a day. Once the owner goes on without the file, every room without a time of its own deletes what is older than a day, and that cannot be undone. **Set the rooms that keep their messages first**: a time that a room gets while the server waits counts for all its messages, also the old ones. If the server waited already before an update to this version, it goes on waiting and shows a day for every room; what the owner set before the update holds once they go on without the file (tests: `times_given_before_the_update_hold_when_the_server_goes_on` and, for the rest, `core/crates/wabi-server/tests/bad_moments_contract.rs::no_message_is_deleted_while_the_list_of_times_is_missing`).

| What happened | What Wabi does |
|---|---|
| A new server, or a setting that was never saved | Starts as ever |
| The first start with this version | Remembers the files that are there. One that was lost before that is not noticed |
| The whole data folder is copied or restored | The list comes along and fits |
| A backup from before this version is restored | There is no list: starts as ever, and makes one |
| `seen_files.json` is gone or damaged too | Starts as ever. Damage is said in the log |
| Back to an older version and forward again | The older version does not know the list. A file lost there is noticed at the first start of the newer one |
| `server_center.json` or `channel_retention.json` is put back while the server runs | It is not read before the next start, and not written over. Restart the server |
| The owner already saved settings in a new one, and then the old file is put back | Wabi cannot tell the two apart and still lets in only the owner, who chooses "Go on without it"; the file that was put back holds |
| `channel_retention.json` is put back after its times came into the database, or after the server went on without it | It is not read any more, and the server says so at every start. Stop the server and put back the whole data folder from before that, with the file in it |
| Back to an older version while one of the first six was put back as unreadable | It is a damaged file for that version too. Put the backup back first |
| You remove one of these files on purpose | Stop the server and remove `seen_files.json` as well. This is not for `e2ee_state.json` and `conversation_hidden.json` ([why](#encryption-and-deleted-private-chats-in-the-database)) |

Other files are not watched. Without `file_offer_policy.json`, for example, everybody's choice who may offer them files is back to accepted friends.

A file is remembered within a minute after it is first saved. Wabi replaces its files whole, so it never leaves half of one; if another program cuts `blacklist.txt` off between two lines, nobody can see that. After such an accident put the backup back.

**Only the database was put back, and the small files are newer:** account numbers those files name are not given to new people. Restoring the whole folder is still the right way.

## How long rooms keep their messages

That is in the database since January 2027, so every backup of the database has it. In a backup from before it is in `channel_retention.json`: put that back together with the database of the same day. The first start brings it over. See [message retention](../features/MESSAGE_RETENTION.md#the-file-of-older-versions).

## Server Center arrival and moderation state

Include `server_center.json` in the stopped Authority data-directory backup. It stores community rules and acknowledgments, community role choices, moderation reports and actions, raid posture, and the minimal per-member pending-welcome marker. Restoring a stale copy can roll back rules acknowledgments, role access, moderation state, or first-visit progress. Restore it with the matching WabiDB and policy files; do not delete a damaged copy to make the server start.

In `main` since 24 December 2026 (built 23 December 2026): the file also holds `ownerSetupPending`, whether the owner of a new server has not yet finished or skipped the first-time set-up. A copy made before that offers the set-up to the owner once more after a restore; skipping it changes nothing. A copy made afterwards, or by an older version, does not. **Going back to an older version:** it ignores the field and leaves it out at its next save, so after the next upgrade Admin does not offer the set-up; the owner still finds it on Admin › Rules overview. No rule depends on it.

## Admins-on-admins switch

`admin_policies.json` in the data directory holds the owner's "Admins can act on other admins" switch under the key `staff_peer_actions`, with who last changed it (`changedBy`) and when (`changedAt`). Restoring an older copy of this file, can bring the switch back ON with a stale `changedBy`/`changedAt`. After any restore, check Admin › Roles and turn the switch off if you did not mean it to be on. The server logs `staff_peer_actions: admins can act on other admins (owner switch is ON)` at startup when the switch is on. A missing or unreadable file reads as off.

## Who may turn guest access on

In `main` since 24 December 2026 (built 23 December 2026). `admin_policies.json` also holds `guest_access_opening` (`adminsMayOpen`, `changedBy`, `changedAt`): whether admins may let guests in. Only the owner may while the file or the setting is missing, or while either cannot be read. Restoring an older copy can bring "admins too" back. No startup log line names this setting: look at Admin › Rules overview after a restore.

**Going back to an older version:** it ignores the setting and keeps it in the file. Until the next upgrade **every admin can turn guest access on again**.

## Who handles reports, and the Reference Desk before sign-in

In `main` since 24 December 2026 (built 22 December 2026). `admin_policies.json` can also hold two more settings, each with who changed it last and when:

| Setting | Nothing saved | File or value cannot be read |
|---|---|---|
| `report_handling` (`moderatorsHandle`): who handles reports | moderators, admins and the owner | admins and the owner |
| `reference_desk_visibility` (`beforeSignIn`): may people who are not signed in read the Reference Desk | yes | no |

Restoring an older copy can bring an older choice back. No startup log line exists for them: look at Admin › Rules overview after a restore. It lists every rule as it holds now and names a settings file that cannot be read. A rule marked as not understood is damaged by itself: the server takes the strict side, and saving that setting again repairs it. When a whole file cannot be read, the page shows for each rule in it what the server does until the file is repaired or a backup is put back.

**Going back to an older version:** nothing has to be changed first. The older server ignores both settings and keeps them in the file, and they count again after the next upgrade. Until then moderators can handle reports again, and **anybody can read the Reference Desk without signing in, also when you had switched that off**. Take text out of the desk first if that matters.

## Who may add a call helper machine

In `main` since 24 December 2026 (built 22 December 2026). `admin_policies.json` also holds `call_helper_machines` (`adminsMayAdd`, `changedBy`, `changedAt`): whether admins may add a machine that carries calls. The owner and admins may while the file or the setting is missing. Only the owner may while the file or the saved value cannot be read. A value the server cannot read is replaced at the owner's next save; a whole file it cannot read is never written over, so repair it first. Restoring an older copy can bring "the owner and admins" back. No startup log line exists for it: check Admin › Infrastructure after a restore.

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

The same `admin_policies.json` holds two more owner settings: `bot_blob_downloads` (may a bot's key download a file by its fingerprint) and `ai_space_marking` (may admins mark rooms as human or AI spaces). Both are on when the file or the setting is missing, and off when the file or the saved value cannot be read. Restoring an older copy can turn either back on. No startup log line exists for them: check both after a restore.

## Pause of all bots

The same `admin_policies.json` holds the owner's "Pause all bots" switch under the key `bots_paused`, in `main` since 24 December 2026. Bots run when the file or the setting is missing. Restoring an older copy can pause the bots or set them going again: check Admin › Channels after any restore. When the file cannot be read, or the saved value is malformed, every bot is refused; the pause check never refuses a person. While the whole file cannot be read the switch in Admin cannot be changed, because the server never writes over a file it cannot read: repair the file first. A malformed value alone is replaced when the owner resumes with the password. The server logs `bots_paused: every bot is refused (the owner's switch is ON, or admin_policies.json cannot be read)` at startup while bots are paused, and one warning when the file becomes unreadable.

## Private chats in the bot log

The same `admin_policies.json` can hold `bot_activity_log`, in `main` since 24 December 2026: whether the bot activity log the owner reads keeps the ids of private chats. A missing or unreadable value means they are left out, also after an upgrade. Nothing is removed from `bot_audit.jsonl`. Restoring an older copy can bring the ids back: check Admin › Privacy after a restore.

## AIs that answer each other

In `main` since 24 December 2026. The same `admin_policies.json` can hold two more owner settings: `bot_wake` (may AIs answer each other in rooms marked as an AI space, and may members' own AIs call the server's) and `ai_conversation_limits` (when they have to stop). With nothing saved AIs may answer each other, within the usual limits, and members' AIs may not call the server's. When the file or a value cannot be read they may not, and each limit is 1. Restoring an older copy can bring back older numbers, or turn a switch on again: check Server Center › AI after a restore. An older version of Wabi ignores both keys and keeps them in the file; there no AI answers another. Its Admin screen does not show them. A version that knows only the first switch of `bot_wake` drops the second when it saves, which turns it off. How far a conversation had come is never stored: after any restart a person has to call an AI again.

## How much AIs write, and who pays for a bot

In `main` since 24 December 2026.

- `admin_policies.json` can hold `bot_surface_limits`: how many forum posts AIs may write in a row, and how many forum, wiki and card writes one AI may make in a minute in one room. Nothing saved means 10 and 20. When it cannot be read each is 1. An older version of Wabi ignores the key and keeps it in the file; there AIs are not limited outside chat.
- `admin_policies.json` can hold `upload_share` (`percent`, 1 to 100): how much of the disk's free room the files of one person can fill. Nothing saved, or a number that cannot be read, means 50. An older version of Wabi ignores the key and keeps it in the file.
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

- **After a restore.** An older copy can bring a relaxed answer back. Check Admin, Channels and Admin, People. The server logs `channel_deletion: admins may delete channels (owner setting)` or `account_names: look-alike names allowed, exact copies refused (owner setting)` at startup while one is relaxed.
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

**Going back to the previous version.** It does not know the second file. It leaves the file alone, and a listen-only room then silences everybody, the owner included. Nothing opens. When you return to the newer version, the choices are there again, also when rooms were saved in between. Two things to know: a room that was made listen-only by the previous version and has no saved choice lets only the owner speak afterwards; and a backup made by the previous version does not carry the second file.

Mutes and deafens that staff put on somebody are stored as before, and still per room. The newer version also applies them in the rooms under that room. The previous version does not: after going back, somebody muted in the main room can speak in its breakout rooms again. The mute itself is not lost.

## Experimental encryption registry

The public keys of the devices, the wrapped room keys and which rooms are encrypted are in the database since 31 December 2026 (not in `main` yet), so every backup of the database has them. They have nothing to do with the server's root key. Keep client-owned private keys and local browser data under their own recovery procedures: an Authority backup does not recreate them.

Versions before had all of that in `e2ee_state.json`. Keep that file together with a backup from such a version: the first start of a newer one brings it into the database, and after that it is not read any more. A damaged one stops that start. When it is missing although the server has encrypted messages, only the owner is let in ([a file that is gone](#a-damaged-small-file)). A conversation that the file should name and does not waits for encryption again, as a new one does ([more](#encryption-and-deleted-private-chats-in-the-database)).

Restoring an older backup can roll back device revocations and room epochs, so it is not a safe rollback by itself. Coordinate recovery of the complete instance and affected devices.

## Shared conversation notes

The follow-up Shared notes feature writes `conversation_notes.json` beside the database. Preserve it with the **stopped** Authority data-directory backup, including when restoring to another machine. A WabiDB-only export cannot recover these notes. Personal browser Notes are separate and require their own client-side backup.

The sidecar holds readable note text for server-readable rooms and signed ciphertext envelopes for experimental encrypted rooms. Treat it and its backups as sensitive. A missing sidecar means no saved shared notes; an unreadable or damaged sidecar is preserved and note operations fail closed rather than silently replacing it. If recovery is needed, keep the damaged file for diagnosis and restore `conversation_notes.json` from a matching stopped backup, together with the database of the same day. Recipients still need their client-owned keys to decrypt encrypted notes. Removing a note or room from the live server does not erase earlier backups.

## An unfinished community set-up

In `main` since 28 December 2026. `community_setup.json` holds the plan of a set-up while it is built. Keep it with the matching database. Rooms that were made and not opened yet are closed to everybody, also after a restore; Admin › Channels offers to go on or to take them back. An older server does not know that they are closed, and does not start when the server has more than 16 listed roles: finish or take back a set-up, and use the backup from before the update, before you go back to an older version.

## Choices about private chats

In `main` since 24 December 2026. Who deleted which DM is in the database since 31 December 2026 (not in `main` yet). Two small files in the data directory hold what else people chose about their DMs and groups. Neither holds message text. Keep them with the matching database.

| File | What it holds | Missing | Cannot be read |
|---|---|---|---|
| `conversation_bot_workspace.json` | the DMs and groups that let bots change notes, whiteboards, albums, forum posts and wiki pages | off in every chat | off in every chat; people are not affected |
| `file_offer_policy.json` | who may offer each person a file directly | accepted friends only | no direct file offer passes; other uploads work |

A damaged file does not stop the start, and Wabi never writes over it. Stop the server, keep the damaged file for diagnosis, put back the copy from the matching backup, and start again: the files are read only when the server starts.

When it cannot be read who deleted a DM, that DM is closed for both and leaves their lists; other rooms work. After an **older** backup is put back, **people see the DMs again that they deleted since, with everything in them**. A DM that both people deleted is erased from the live server only, not from earlier backups.

Versions before kept this in `conversation_hidden.json`. It shows who had a DM with whom, so treat it and its backups as private. The first start of a newer version brings it into the database. After that it is not read any more, and the server deletes it when it has run on ten different days since. When it names a DM that the database does not know, because an older database was put back, the files and notes of that DM are erased only when both people have it deleted, not when one of them does.

**Going back to a version before 24 December 2026.** It knows none of this and leaves the files in place. While it runs: a deleted DM shows in the list again, with its history, for the person who deleted it; one person's delete removes the DM for both, as it used to; bots may change things in private chats without the switch; everybody may send direct file offers to everybody. An erase that was not finished stays unfinished. After you upgrade again the saved choices hold as before (rehearsed with `f66c6aa`, 23 December 2026).

## Field pilot sessions

The optional local field pilot is disabled by default. Set `WABI_FIELD_PILOT=1` when starting the Authority for a supervised adult/test-account trial; `GET /api/field/capability` then returns `{"enabled":true}` to a signed-in caller. Since December 2026 (owner's answer 39; in `main` since 22 December 2026), every `/api/field` path answers 401 to a caller with no credential whether the pilot is on or off, so a stranger cannot tell whether it is on; a signed-in caller (guests and bots included) gets 404 when it is off. Only a server owner/admin can create a session. Invited registered participants must explicitly consent before seeing the shared session or reporting. No field session routes work when the flag is absent. The pilot writes `field_sessions_v1.json` in the Authority data directory. It contains the active session roster, consent state, and each participant's latest manual check-in and map position in **server-readable plaintext**. The Authority operator and anyone with the data directory or a stopped backup can read the file. The optional map image path points to a public `/uploads/` asset; use only a generic, non-sensitive background image.

Include this sidecar in the **stopped** full data-directory backup. A WabiDB-only export cannot recover it. A missing file means no saved field sessions; a damaged or unreadable file makes field operations fail closed. Restore a matching backup after preserving the damaged file for diagnosis. Ending or leaving a session removes its live records; expiry removes them on the next field API request or the Authority's 30-second sweep while the pilot is enabled. The first sweep also runs at startup. Neither action erases earlier backups or proves erasure of old filesystem blocks. Keep and destroy backup copies according to the outing's agreed retention policy. A restored older backup can reintroduce a location report or prior consent state, so review restored field sessions before allowing members onto the restored Authority.

## Upload registry and revocations

At a start the server looks for every uploaded file. **One that is missing, cannot be read or has other bytes than the uploaded ones does not stop it** (not in `main` yet, built 2 January 2027; before, the server refused to start). Nobody can open such a file, and everything else works. The server prints the first few names, Admin › Overview says how many there are, and Admin › Storage lists them and says why. An antivirus may have taken one, which happens to game mods and small programs, or somebody who made room on the disk. While the server runs it looks again every hour, whenever somebody opens Admin › Storage, and when somebody opens a file that was written to.

**To get one back,** put it into the uploads folder under its long name, the second line in Admin › Storage. It opens again with the next look. If its message was deleted in the meantime, it stays closed; where the files of deleted messages are erased from the disk, it is erased too, and `erased_message_files.jsonl` says so (`cameBack`). A file that is there and cannot be read needs something else: the server must be allowed to read it, or the disk is failing. A browser that has a copy of a photo keeps it, so some people still see it.

**When most of them are missing at once, the server does not start:** more than 20 files and more than half of all, or all of them when there are more than two. Then it is another folder, or half of a backup. It names the folder, some of the files and their number, and deletes nothing. If they are gone for good, start once with that number: `WABI_ACCEPT_LOST_UPLOADS=22`. If it is another number by then, it refuses again. When a disk goes away while the server runs, the server goes on and says it once, and the files open again when the disk is back. It reads all of them once more then, because such a disk can have damaged them.

**After a move to another computer, look at Admin › Overview before you delete the old folder.** A few files that were not copied do not stop the start.

**Backups:** a live backup is made without the files that are missing, and there is none when most of them are ([`checkpoint_uploads_missing`](OPERATOR_CHECKPOINT_CONTROL.md)). For a file that is there and cannot be read it holds zeros. What it is without stands on the screen of the server and in its log, and [`verify-inactive`](LIVE_CHECKPOINT_ARCHIVE.md) counts it. With the server stopped, `wabi-instance-snapshot export` says how many were missing when the server last looked. The desktop app's own backup does not say it: look at Admin › Overview. In both of these, one file that cannot be read ends the backup, which names it.

All this is about files with a record in the database. One from before those records is not looked for: Admin › Storage shows it as missing, and Admin › Overview does not count it. [`wabi-upload-backfill`](LEGACY_UPLOAD_BACKFILL.md) gives such files their record.

The server reads a file from end to end, and compares it with its fingerprint, only when the file is new to the registry or was written to since: the registry notes that moment for each file (`unchangedSince`). Without the notes every file is read once more, which takes a second for every gigabyte or two, and far longer on a hard disk. That is so at the first start with this version, and after a restore that gave the files another date. A file that went bad on the disk by itself, with the same size and date, is not noticed at a start; checking a restored backup with [`verify-inactive`](LIVE_CHECKPOINT_ARCHIVE.md) reads everything.

Include `upload_registry.json` in the stopped data-directory backup with the matching configured uploads directory. It contains upload ownership and revoked filenames. New revocations are also in the database and are merged into the registry at a start; upload metadata and bytes still need their matching stopped copy. A malformed registry blocks Authority startup. A missing registry also blocks startup when the uploads directory is nonempty, because the server cannot tell whether old upload URLs were revoked. An absent or empty uploads directory can start without a registry on a fresh installation. The registry is saved before the first upload writes a byte, so a new server that is stopped during that upload starts again (in `main` since 24 December 2026; before, it refused).

If startup reports a missing or damaged registry, keep the Authority stopped. Preserve the current data and uploads trees for diagnosis, then restore the **matching stopped** data and uploads trees, including `upload_registry.json`, from a trusted backup. Do not create an empty registry or copy one from a different point in time to clear the error. If this is a legacy installation that never had a registry, keep its existing uploads out of the served directory while you inventory their ownership and past access policy; do not publish the old URLs as if they were fresh uploads. A valid but older registry is repaired only for revocations that are in the database; decisions from before that, and who owns which upload, cannot be made again from it. See the [local persistence check](../testing/UPLOAD_REVOCATION_RECOVERY_2026-09-27.md).

## How uploaded files open

In `main` since 24 December 2026 (built 23 December 2026). `upload_links.json` in the data directory holds the owner's two settings from Admin › Storage: `plainLinksWork` (do files open from a plain link) and `linkHours` (how long a signed link lasts, 1 to 168), with who changed them last and when. It holds no link and no key. Keep it with the rest of the data.

| | Files open from a plain link | A signed link lasts |
|---|---|---|
| The file is missing, or nothing was saved | yes | at most 12 hours |
| The file cannot be read | **no**, only signed in or with a signed link | at most 1 hour |

If the server had the file before and it is gone at a start, that counts as "cannot be read" (see "A damaged small file").

**After a restore, look at Admin › Storage.** A backup without this file and without `seen_files.json`, or an older copy, opens every file for anyone who has its address again if you had switched that off since. A damaged file does not stop the start. The log names it as an error, and saving the settings again in Admin › Storage repairs it; a copy of the damaged file stays beside the new one as `upload_links.json.damaged-<time>` and can be deleted once you have looked at it.

**Going back to an older version:** nothing has to be changed first, but the older server does not know this file. **Every uploaded file then opens again for anyone who has its address, also when you had switched that off.** The settings stay in the file and count again after the next upgrade. Files that a deleted message closed stay closed: they are in `upload_registry.json` and in the event history like every other removed file, and older versions refuse them too.

`upload_closings.json` beside it names deleted messages whose files were being closed when the server stopped; the next start finishes them. It is nearly always empty. Without it such files stay open, so keep it with the rest of the data. An older version ignores it. In `main` since 24 December 2026 (built 23 December 2026) it also names deleted rooms whose files are being closed, and closed files that are still to be erased: until a report is closed, for example, or for the minute after a room was deleted. Without it, or after an older version saved it, those stay on the disk, closed.

### Erased files and backups

In `main` since 24 December 2026 (built 23 December 2026). `admin_policies.json` can hold `erase_deleted_message_files` (`eraseFromDisk`, `changedBy`, `changedAt`): whether the files of deleted messages are also erased from the uploads folder. Off while the file or the setting is missing; nothing is erased while either cannot be read. An older version ignores it and erases nothing. The files of a deleted room are erased whatever it says.

- **A backup keeps what is erased later.** To be rid of a file altogether, also remove the backups that hold it. How long those are kept is up to you.
- **Restore the database and the uploads folder from the same backup.** An older database with a newer uploads folder misses files that were erased since: messages show them, and nobody can open them ([below](#upload-registry-and-revocations)). That holds for "Delete bytes" in Admin › Storage too.
- **A backup from before a delete brings the message and its file back**, open as they were.
- A live backup waits until an erase that has begun is done, and new ones wait for the backup, so it never holds half of one. When you copy the folders yourself, stop the server first.
- `erased_message_files.jsonl` in the data directory says who caused each erase. It names accounts and files; keep it with the rest, or remove it when you no longer need it.

Changing the server's sign-in secret ends every signed link, like every sign-in. The app fetches new ones after people sign in again.

## Community entry-point roster

The list of addresses is in the database. An existing `community_roster.json` is taken over once; the file stays as it was and is not read again. A restored server with the same root key signs the list as the same community.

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

A plain restore signs everyone out. It writes a new random sign-in key to `data/jwt_secret` (64 hex characters, mode 0600) in the restored copy, and a marker file, `data/signed-out-on-restore`, that holds the time of the restore. Anyone on the machine may read the marker (mode 0644): it holds no secret, and the server often runs as another user than the tool. On its first start from that copy, before it answers any request, the Authority signs every account out through its existing revocation list and then removes the marker; if it cannot record the sign-out or remove the marker, it refuses to start. So every sign-in made before the restore (access and refresh tokens) and every Lore connect token (`wabi-sync` login) made before it is refused, even when the server takes its key from `WABI_JWT_KEY` or `JWT_SECRET` (for example from `.env` under Docker Compose) and that value was not changed; people sign in again, and `wabi-sync` users run `wabi-sync login` again. Push devices registered before the restore are cut off by that sign-out (they stay in `web_push.json` until the server next tries to notify them, then are dropped). Background push usually returns by itself when a person signs in again on a device that still allows notifications; otherwise they turn Notifications off and on again in Settings › Notifications. **Guests cannot come back after a restore:** they have no password to sign in again with, and a guest account without a connection is removed a few minutes later, as always; their messages stay. The archive and the original tree keep their old key and get no marker. The command prints this, together with what the backup cannot contain: bans, password and role changes, revoked bot keys, revoked invites and used recovery codes from after the backup are not in it, so repeat them; bot keys revoked since work again (they are not ended by the sign-out). The server prefers `WABI_JWT_KEY` or `JWT_SECRET` over the file, so with one of those set the new file key is not used; the sign-out still happens, but whoever has that environment value can still make new sign-ins, so set a new value (for example from `openssl rand -base64 48`) if it may have leaked. The restore prints a separate warning when it can see one of these variables in its own environment. Helper machines that check sign-ins with the same key need the new value too. `--controlled-move` and `--inactive` restores, and live (V2) backups, do not write a new key or the marker; a restore made by copying files with `cp` keeps the old key until you run `rotate-signing-key` (step 7 below).

An archive or desktop snapshot taken of a restored copy before its first start still carries `data/signed-out-on-restore`, so any restore of it also signs everyone out at its first start. If the server refuses to start because it cannot record the sign-out, fix the cause (for example free disk space) and start again; do not delete the marker to get past the refusal, or every old sign-in stays valid. The one exception is the server's own message that everyone was signed out but the marker could not be removed: the sign-out is then recorded, and it asks you to remove the marker by hand.

**Check the clock before the first start.** The sign-out covers every sign-in made up to the latest of three times: the restore's time, the newest change in the restored data, and the server's clock at its first start. If the clock of the restoring machine and the clock of the server are both behind (a small computer with no clock battery, before it gets the time from the internet), sign-ins the old server made after the backup can stay valid when the server reads `WABI_JWT_KEY` or `JWT_SECRET` from `.env`. The restore warns when its clock is earlier than the newest change in the data. The server starts all the same and writes an error to its log when its clock is more than five minutes earlier than the restore or the data; people can sign in at once either way. A clock that runs ahead leaves no gap: a sign-in made after a restore with such a clock ends when you restore the backup again. One more gap is known: sign-ins the old server made while its own clock was wrongly set to the future, longer ago than the last 1000 changes in the data. Whatever the clocks say, a new key ends every earlier sign-in: before the first start, change the key the server uses (WABI_JWT_KEY if it is set, otherwise JWT_SECRET) to a new random value of at least 32 characters, for example the output of `openssl rand -hex 32`, and give helper nodes the same value. After the first start, with the clock right, the owner can also end every sign-in with `POST /api/admin/revoke/all` (see `docs/SECURITY-MODEL.md`); no screen has a button for it.

For a trusted remote site, the separate [encrypted instance inbox](ENCRYPTED_INSTANCE_INBOX.md) can stream and store this ciphertext under an immutable ID, then provide a hash-checked download. It was exercised with a disposable loopback export/send/fetch/restore fixture. It does not make the backup live or ready for automatic promotion.

The command prints the restored data and uploads paths. Keep the original Authority fenced/stopped, supply any external config or services from the [instance recovery inventory](../architecture/INSTANCE_RECOVERY_INVENTORY.md), and verify the restored server before changing traffic. Losing the age private key makes the archive unreadable. An interrupted restore can leave a private `.wabi-restore-*` staging directory; inspect and remove it only after confirming no restore is running. For a planned move between two hosts, use `restore --controlled-move` and the fence receipt below; a plain restore is for isolated backup inspection or a separately controlled disaster recovery decision and does not prevent a second writer from starting.

The export/restore path is a **stopped backup and isolated restore**, not a hot snapshot. The separate guarded move commands below require operator control of the old writer. The snapshot tool holds the local advisory lock during export, fencing participating current binaries. It cannot fence older binaries that ignore that lock, another filesystem copy, or an independently writable host; keep all old writers stopped. Historical backups may contain content later deleted or expired, so restoring an older archive requires the normal retention/privacy review. External plugin/Lore stores and environment-managed secrets remain separate. The tool refuses missing persisted core-key files, but cannot prove that a running deployment actually used those files when environment overrides were set; preserve and restore the root-key override separately, and consider replacing a sign-in key override after a plain restore (above).

If `data/wabidb/writer-fenced-v1` exists in an archive, the restored WabiDB engine rejects new local canonical commits and the full Wabi Authority refuses to boot from that tree. Keep that marker with the data. Deleting it does not establish a safe promotion: the previous Authority may still be writable, and no distributed lease exists yet.

### Candidate controlled move of a stopped Authority

For an operator who controls both machines, the snapshot tool can retire the **old stopped data tree** before creating its replacement. This is a planned move, not failover of an unreachable Authority. Fence the old tree before export so the archive itself proves it was made from a fenced source; no later canonical WabiDB write should be acknowledged by that tree. Keep the old process stopped throughout.

1. While the old Authority is healthy, publish the intended new HTTPS URL as an approved Anchor entry point and verify it reaches the old Authority. Let clients fetch the signed roster before the move; otherwise a dead original address cannot tell them where to connect. A plain HTTP private URL still requires manual sign-in under the current client rules.
2. Stop the old Authority and verify its process exited. Leave the persistent `wabidb/.lock` in place; the snapshot tool must acquire its OS lock. If a legacy root `.lock` exists, confirm every old Wabi process is stopped before removing only that legacy file. Never remove the engine lock to force the snapshot tool past a live writer. Run `wabi-instance-snapshot fence-stopped --data-dir /srv/wabi/data` on the old machine. It durably writes `wabidb/writer-fenced-v1` and checks the locks again. Keep the marker in place. Then export the encrypted whole-instance archive as above. An archive made before the fence is refused by `restore --controlled-move`.
3. Move the encrypted archive to the new, isolated machine. Restore it with `wabi-instance-snapshot restore --input /secure/handoff.age --identity-file /secure/wabi-recovery.agekey --target-root /srv/wabi-recovered --controlled-move`. The restore verifies that the archive contained the old writer fence, removes that fence only from the inactive replacement copy, and writes a private `data/wabidb/activation-pending-v1` marker. Both WabiDB writes and the full Authority startup refuse the replacement while it is pending. Keep it stopped.
4. On the **old** machine, run `wabi-instance-snapshot fence-stopped --data-dir /srv/wabi/data --archive /secure/handoff.age --receipt /secure/fence-receipt.json`. This form now requires the old writer fence to exist already; it checks the locks and writes a private proof bound to the exact encrypted archive. If it reports an error, treat the move as unsafe until the old process and both data trees have been inspected. Copy the receipt to the new machine over the protected operator channel.
5. On the **new** machine, run `wabi-instance-snapshot activate-restored --target-root /srv/wabi-recovered --receipt /secure/fence-receipt.json`. This checks the restored root key, encrypted archive hash and old-host proof before durably removing the pending marker. A missing, altered or different-archive receipt leaves the copy inactive. Start the restored Authority with matching external secrets/configuration. Verify readiness, login, representative messages, uploads and deletion/retention state. Publish a new signed roster version that labels the new URL as Authority and removes or retires the old entry, then shift traffic. Keep the old tree fenced.

The receipt is a workflow guard bound to the encrypted archive and its persisted root key. It records the old tree's fence at receipt time; the archive's embedded fence establishes that it was exported after the fence was present. It cannot independently attest the state of a remote machine or detect an operator removing the fence and restarting the old Authority between steps. Because the restored archive contains the same root key, a person with the decrypted restore could fabricate an equivalent receipt. Keep control of both hosts and activate only one replacement copy. This is not a distributed lease and cannot prevent another unfenced copy from starting. The procedure cannot safely promote a standby while the former Authority is unreachable or merely partitioned: it cannot place a fence on a machine the operator cannot control. It does not create a live checkpoint or choose a writer by quorum. Do not remove the marker from the old data tree to rejoin it; reconcile or reseed from the current Authority instead.

### Look into a backup without starting a server from it

`restore --inactive` unpacks an archive into a new directory that no server starts on: it writes the marker `data/wabidb/writer-fenced-v1`. From the backup of a stopped server it leaves the sign-in key (`data/jwt_secret`) out. **A live backup keeps the key in the copy**, with or without this option: whoever gets that folder can make valid sign-ins for the running server, so keep it as safe as the server itself. Use it to check that a backup can be decrypted and is complete. To run a server from the backup of a stopped server, restore it again without `--inactive`. A live backup can't be started as a server, no command does that yet.

A retired machine that comes back does not catch up. Its data tree stays fenced, and every change after the move is only on the new Authority. Restore a new backup of the new Authority there, or remove the old tree.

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

If you set `WABI_UPLOADS_DIR`, set it to the restored folder (here `/srv/wabi-restored/uploads`) before you start the server. Without its files nobody can open them, and when most of them are missing, the server does not start and names the folder it looked in (seen in the rehearsal of 23 December 2026, when this example still left the uploads out).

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

Put back whole folders only. A `wabi.sqlite3` from one day with the `wabi.sqlite3-wal`, the settings or the uploads of another day is not a backup of anything.

## Version compatibility

Before every update of a server that matters: stop it, make a backup, write down the version you leave (`git rev-parse HEAD`), then update.

A newer version can change how things are stored. It can always open the data of an older one. The other way round it often cannot, and then it refuses to start instead of guessing.

### The move into one database

*From the version with one database on (January 2027).*

Until then Wabi kept an encrypted log of every change, with several files beside it. Now everything is in one SQLite file, `wabidb/wabi.sqlite3`. **The first start moves the data over, once.**

- It takes seconds for a small community, and says on the screen when it is done. Do not stop it. If it is cut off all the same, nothing is lost: the next start begins again. With Docker the server counts as "starting" meanwhile, for five minutes at most (`start_period` in `docker-compose.yml`); with many gigabytes make that longer first.
- The older version had a log of all changes, and saved tables beside it. When the log is complete, everything comes from it, also what the saved tables had lost. Otherwise the saved tables come over as they are, and what is newer comes from the log. Every saved row is compared with what arrived before the old files are put away. When something is missing that nobody can make up for, the server does not start, says why and what helps, and has changed nothing. The desktop app shows the same words under "What the computer says".
- It needs about as much room as the folder `wabidb/projections` has now. Without that room it says how much is missing, and changes nothing.
- A folder with a part missing is not taken for a new server: when no change is left in the older files, only `storage-manifest.json` or empty folders for example, the start is refused. Put the complete folder back from a backup. If that server never got as far as a first member, delete what the message names and start again.
- The same holds from now on when there is no `wabidb`, or an empty one, and the files beside it name accounts: a copy that broke off looks like that, and so does a disk that is not there. To begin a new server, take an empty data folder.
- Copy the whole folder, not a part of it, and only while the server is stopped. The older version kept a list of all changes in `global/commit-index`, in several files, and saved its tables now and then and at an ordinary stop. The move reads that list once from its beginning, and finds stored changes that the list does not name. When something is missing in the list, it asks the saved tables whether they really have every message, room, account, password and list of members that they say they have, and the right owner.
  - A few stored changes without a place in the list can be from a power cut or a full disk. They do not come over. The server starts, and says at every start what it found. Before people write again, look whether messages are missing, or something is there again that was deleted. When it was long ago and the older version has saved its tables since, it ran without those changes too: then only the server's log names them.
  - The server also starts and says so when the log beside the saved tables is not there, or ends earlier, and the tables are from an ordinary stop: what was written after they were saved may be missing. When they are from a server that was killed, or that ran while it was copied, the start is refused.
  - **Row(s) of the saved tables say something else than the log:** everything came from the log, which has every change. It happens when the folder was copied while the server ran, or when the older version went on with a part of the list missing and somebody put that part back. Have a look at the table that the message names. The older files stay until you delete them.
  - **Row(s) of the saved tables are not from any change in the log:** so the log lacks something, although nothing else may show it. The saved tables were used as they are. The older files stay.
  - **Row(s) from the log are not in the saved tables:** one side lacks a change. When the message goes on with "and the log does not name every change", everything came from the log: most likely the saved tables had lost these rows, but a change that is missing in the log can also have deleted them, and then they are back. Otherwise the saved tables were used. Have a look at the table that the message names. The older files stay.
  - **The saved tables do not have what they say:** everything came from the log, and as far as it shows nothing is missing. The older files stay.
  - **The older version went on without some changes:** they are stored, but neither its list nor its saved tables have them. A copy without the newest file of the list and without the newest saved tables does that, as soon as the older version was started on it. This server starts, names the first of those changes at every start, and everybody has to sign in again. It notices messages, rooms, accounts, passwords, lists of members and the owner; of anything else it can only say that the list does not name it. They stay in the older files only. If you still have the folder from before, or a backup, look which one has more.
  - **Changes are certainly missing:** more than 32 in one place (32 more for every file of the list with nothing in it, which a start leaves when the power goes or the disk is full), a damaged place in the list, or a file of it that is gone; the saved tables do not have those changes either, and the older version has not gone on since. Then the start is refused. Put the complete folder back, from the original or from a backup. **The older version is no help here: it reads the list up to the hole, starts without a word, and every message after that is gone.**
  - Only when there is no complete copy anywhere, or when the original says the same: start once with [`WABIDB_ACCEPT_MISSING_CHANGES=yes`](#a-setting-for-one-start). Everything that can be read comes over. **What was deleted or changed in the missing part is as it was before:** messages, roles, members of private groups, passwords. So everybody has to sign in again, and you look at roles and private groups before you let people back in. When the saved tables and the log both lack something, the one with more messages is used. A change that is reported as left out can be there in part when the two saved files are from different moments, as in the copy of a running server: what it did to messages, rooms and lists of members is there, and the rest is not. The server says at every start what it left out, and the older files stay for good. (The original can say the same when many changes failed one after the other, while the disk was full for example. Then nothing is missing.)
  - When nobody owns the server in what is left, or the owner's account is not in it, it does not start, whatever the settings say: the next person to sign up would own it, or nobody could run it. A server that only guests have ever used comes over all the same, unless something may be missing: then start the older version once more and sign up there first. The same when the very first sign-up broke off.
- When the disk cannot read a part of a file, the message names the file. Copy the whole folder to another disk first: a disk like that gets worse. Then start on the copy.
- The old files are in `wabidb/before-sqlite` until the server has run on ten different days, then it deletes them. A note in that folder says so. **What somebody deletes in that time is still in there.** If you do not need them, delete the folder yourself.
- They stay for good when something may have been missing at the move, when the database is damaged or has a row that nobody can read, and when the note is missing or belongs to another move. The server's screen says so at every start, and so do Admin › Overview and the host page of the desktop app. Then deleting them is up to you.
- When one of the older folders cannot be moved there (it belongs to another user, for example), the server names it and does not start. The database is complete then: move the folder yourself and start again. A folder with something of its own mounted on it is noticed before anything is moved.
- The database is not encrypted on the disk. Before, the log was, but the messages were also readable in the files beside it. If the disk can be stolen, encrypt the disk.

**Backups from before** can be put back on this version: the first start moves them over in the same way. The other way round, the version before refuses a backup of this one: a live backup before it unpacks anything, the copy of a stopped server when it is started on it.

**Data older than the summer of 2026**, or from a version that did not know voice mutes yet (before the end of September 2026): with a complete log it comes over like any other. When the start refuses and asks for it, start the last version with a log once (Git tag `before-sqlite`), stop it in the ordinary way, and start this one again.

**When the version before no longer starts after a power cut**, with "not all indexed events could be recovered": a shared file of about 4 MB or more was enough for that in versions before 31 December 2026, and nothing was damaged. Start this version on the same data, and the file comes along (test: `import::tests::a_shared_file_too_large_for_the_older_version_comes_along`).

**When the start says that a change does not open with the root key**, the server ran with another root key at the end (a `WABIDB_ROOT_KEY` that was added or changed). Start the version before once with that other key, stop it in the ordinary way, and start this one with the right key.

**Going back**, to the state before the move, as long as the folder `before-sqlite` is there:

```bash
# The server is stopped. Each step runs only if the one before it worked. The newer data
# goes to data/after-the-move, outside of the folder that is backed up. The order matters:
# whatever stops it halfway, no version takes the folder for a new server.
cd data/wabi-server/wabidb && test -d before-sqlite/global && test -f before-sqlite/storage-manifest.json \
  && mkdir ../../after-the-move && mv wabi.sqlite3* projections ../../after-the-move/ \
  && mv $(ls -d before-sqlite/global before-sqlite/projections before-sqlite/streams 2>/dev/null) . \
  && mv before-sqlite/storage-manifest.json . && echo "The older files are back." \
  && rm before-sqlite/about-these-files.txt && rmdir before-sqlite
```

Then start the version from before the update. Everything written since is lost. **To keep it**, run this instead, with the server stopped, and do what it prints, in that order; it works at any time later too. What it writes is a copy of everything, not encrypted: delete it when you do not go back after all.

```bash
wabi-server --data-dir data/wabi-server --write-older-files ../older
# Docker: the new folder has to be inside the data folder, here data/wabi-server/older.
docker compose run --rm wabi-server --data-dir /data --write-older-files /data/older
```

### Going back after somebody made a meeting

From the version with [meetings](../features/MEETINGS.md) (January 2027) to the one before it, which has the one database too: nothing has to be changed. Stop the server in the ordinary way and start the older one. It shows no meetings and knocks for none. It leaves their tables in the database alone (`meetings` and `meeting_answers`), so the next newer version has every meeting again. Tried on 2 January 2027 on a copy of a real server, back and forward again.

### Every message once

*Not in `main` yet (built 31 December 2026).*

The version after the one that brought the database stores each message once instead of twice, and knows from the database how long a room keeps its messages. **Its first start writes all messages anew, once.** For a small community that takes a second or two; do not stop it. If it is cut off all the same, nothing is lost: it is one change, and the next start begins again. A message whose record is damaged, so that no version can read it, comes over as it is: no list shows it, as before, and `wabidb-cli check` names it. The files of the older version then stay. A server that still has a log gets both moves in one start.

It needs about as much room on the disk again as the messages take. The version before cannot open the database afterwards. **To go back**, write the older files as above (`--write-older-files`). With them starts every version from before the database, and also the first one with it, which moves them in once more.

### Encryption and deleted private chats in the database

*Not in `main` yet (built 31 December 2026).*

The version after that brings two more files into the database at its first start: `e2ee_state.json` (devices, keys and rooms of the experimental encryption) and `conversation_hidden.json` (who deleted which private chat). A damaged one stops that start and is not touched.

**Before this update, look whether `e2ee_state.json` is there** when somebody uses the experimental encryption. An older version that lost it said nothing and wrote a new one when the next app came. So what the file does not say is not taken for "readable":

- **The database has encrypted messages, and the file is gone:** only the owner is let in, as [above](#a-damaged-small-file). Put the file back from a backup and start again, or go on without it.
- **The file does not name a conversation that it should name**, because an encrypted message is stored there, or because it was made since 26 September 2026 (every new one has been in the file since then): it waits for encryption again, as a new conversation does. The server's screen says how many there are. Where everybody's devices can encrypt, the app turns it on by itself, and that cannot be undone. Elsewhere people choose server-readable messages once, on their own devices. AIs and bots are silent there until everybody in the conversation has chosen. Nobody's messages are touched, but a conversation that really was encrypted can stop working on the devices that know it: they keep their old key, and the server does not take what they send. So look for a backup with the file first.
- **The file is gone and nothing shows that there was one**, or the owner goes on without it: every DM and group waits for encryption again. That also happens where nothing was lost: a server on plain http whose private conversations are all from before 26 September 2026 may never have had the file. When `seen_files.json` is not there either, nothing tells whether a version with the file ever ran here. Then only the conversations made since that day wait, and older ones without an encrypted message stay as they are.
- **`conversation_hidden.json` is gone:** people see the private chats again that they had deleted. Nothing in the database shows that, so the server's screen says it at this start: "That is right when nobody ever deleted a private chat for themselves." It says the same of a missing `e2ee_state.json`.
- **A file that is put back after this start is not read any more.** The server says so at every start, and does not delete it. To use it, stop the server, put the whole data folder back as it was before the update, with that file in it, and start again.

The old files, `channel_retention.json` among them, stay where they are until the server has run on ten different days since, and as long as `wabidb/before-sqlite` is there: an older version needs them. Then the server deletes them. Who had a private chat with whom, and what people deleted in that time, is still in them. If you do not need them, delete them yourself, together with `wabidb/before-sqlite` and not before.

The version before cannot open the database afterwards. **To go back**, write the older files as above (`--write-older-files`): these two are among them, and what it prints says where they belong. One that the server still waits for is not among them, and the version before does not wait for it: it starts as if nothing had been in it. So put it there from a backup first.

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

## The server has another address now

To a browser and to the Wabi app, a new address is another server: everybody signs in there once more. The sign-ins from the old address still count for up to 30 days. If you give that address up, end them before its name runs out, because after that it can belong to somebody else. With `WABI_OPERATOR_SECRET` set, run this on the machine itself, with a time at which nobody used the old address any more:

```bash
curl -X POST -H "x-operator-secret: $WABI_OPERATOR_SECRET" -H 'content-type: application/json' \
  -d '{"before":"2027-01-31T18:00:00+07:00"}' http://127.0.0.1:3091/api/operator/revoke-all
```

The answer repeats the time. Wabi renews a sign-in about every quarter of an hour while it is open, and the last renewal counts: whoever signed in after that time, or had Wabi open after it, stays signed in. The others sign in once more; their messages and files stay. A phone gets notifications again once Wabi was opened on it after that time. Lore folders and AIs that were connected before that time have to be connected again; the keys of bots stay as they are. An older server does not know the time and signs everybody out.

## What is **not** a backup today

### Copies between running servers

There are none. A server that copied itself to another one while running existed as an experiment and was taken out on 30 December 2026 (the git tag `takeover-code-2026-12-30`). Use backups.

### Copying the folder of a running server

A database file and its `wabi.sqlite3-wal` that were copied at different moments do not fit together, and the settings beside them can be from another moment too. Stop the server first, or use the live backup ([LIVE_CHECKPOINT_ARCHIVE.md](LIVE_CHECKPOINT_ARCHIVE.md)).

For the database alone, `wabidb-cli copy <data>/wabidb <new file>` makes a whole copy while the server runs. It is not a backup of the server: uploads, settings and keys are missing.

## Recovery priorities

When a host fails, preserve evidence before experimenting:

- keep the original data directory read-only if possible;
- copy it before attempting repair or format conversion;
- preserve the exact root key/configuration that belonged to that data;
- avoid repeatedly starting different Wabi versions against the only copy;
- put back a backup that is known to be good, instead of repairing files by hand.


## When the database is damaged

A power cut or a crash does not damage it. A failing disk can, or a program that wrote into the file. Wabi says so when it finds it, writes nothing more, and still lets people read what can be read.

1. Stop the server and copy the whole data folder. Work on nothing but copies from here on.
2. `wabidb-cli check <data>/wabidb` lists what is wrong. It only reads, so it also looks at a backup on a disk that is write-protected. Build the tool from the same version as the server: `cargo build --release -p wabidb --bin wabidb-cli`. The server image does not contain it.
3. Put back the newest backup, on another disk if this one is failing.
4. If the backup is too old to lose what came after it, SQLite's own tool can save what is still readable, from the copy: `sqlite3 wabi.sqlite3 .recover | sqlite3 saved.sqlite3`. Then move `wabi.sqlite3`, `wabi.sqlite3-wal` and `wabi.sqlite3-shm` of the copy away, all three, and give `saved.sqlite3` the name `wabi.sqlite3`. Look at it with `check` before you use it, and expect gaps.

**Never put a `wabi.sqlite3` beside the `wabi.sqlite3-wal` of another one**, also not when you take just that file out of a backup. SQLite would write the one into the other. Move all files whose name begins with `wabi.sqlite3` away first.

A stopped server with a damaged database gives no backup: `wabi-instance-snapshot export` looks at every page first and refuses. To save what is left all the same, add `--even-if-damaged`. It also refuses a folder whose database is gone, with or without that switch: a backup of it would start nowhere.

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
