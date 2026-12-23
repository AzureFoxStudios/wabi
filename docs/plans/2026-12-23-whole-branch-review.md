# The whole branch attacked at once

Date: 23 December 2026. Branch: `claude/whole-review`, started from `claude/bold-pasteur-gfch5s` at
`72edfaa`. Not in `main`, not live. Attacked and repaired by AI agents on local servers with made-up accounts.
No person has reviewed it.

More than a dozen chats built the work on this branch, and each part had its own review. This page is
about what happens where two parts meet. "Live" means the version that runs today, `f66c6aa`.
A finding is only what was seen to happen. What was only read is listed as suspected.

## In plain words

- **The worst: the whole server could stand still for good.** Five ways were proved, each with two
  ordinary things at the same moment, for example deleting a message with a picture while staff ban somebody.
  Only a restart helped. All five are repaired. Three of them were new on this branch, two are in the live version.
- **Anybody signed in, a guest too, could freeze the server and hold off their own ban**, with one request
  that never ends. Live has this too. Repaired.
- **A deleted message could be read back** by reporting it. Live too. Repaired.
- **The owner could be locked out** by a server ban from before they were the owner. Live too. Repaired.
- **A request begun before a ban could still write after it.** Live too. Repaired in one place for all routes.
- No way was found to read a private chat, to become an admin or the owner, or to get an AI
  into a room its keeper cannot open.

## Findings that are repaired

Each has a test that failed before the repair, unless the last column says otherwise.
The tests are in `whole_branch_review_contract.rs`, `events_meet_sign_outs_contract.rs`,
`call_state_contract.rs`, `message_delete_upload_contract.rs`, `ai_connections_contract.rs` and
`request_time_limit_contract.rs`.

| | How bad | What happened | What holds now | Live too? | Commit |
|---|---|---|---|---|---|
| 1 | Critical | Deleting a message that has a file, while staff ban somebody: the server stood still for good | The delete lets go of the sign-in it checked before it waits | no | `24d2ecc` |
| 2 | Critical | A call request whose last byte never comes kept every ban waiting, and everybody behind the ban | The request is read whole first | **yes** | `24d2ecc` |
| 3 | Critical | Picking a role by reaction while a sign-in is renewed: stood still for good | As 1 | **yes** | `8847982` |
| 4 | Critical | Deleting a big private chat while a sign-in is renewed: the same | As 1 | no | `8847982` |
| 5 | Critical | Opening a chat with one's own AI while a sign-in is renewed: the same | The event asks with the proof it holds | **yes** | `8847982` |
| 6 | High, rare | The owner saves two settings at once while somebody signs out: the same | The password is checked before the settings are locked. Proved by script, no test | no | `8847982` |
| 7 | High | A report about a deleted or run-out message answered with its full text, to members, guests and bots | "Message is no longer available to report" | **yes** | `408e7ee` |
| 8 | High | A server ban kept the owner out, and nobody in the app could lift it. Ownership could go to a banned account | No server ban counts for the owner. A banned account cannot be made the owner | **yes** | `408e7ee` |
| 9 | Medium | A former owner who was banned took the server back with an old recovery code after an operator reset | Refused like a wrong code while they are banned | **yes** | `408e7ee` |
| 10 | Medium | A request begun before a ban, a sign-out or a new bot key still wrote after it: shared notes, uploads, stored files, own settings, a room's name and keeping time | The sign-in is asked again when the body has arrived, for every route | **yes** | `408e7ee` |
| 11 | Medium | The same trick gave links that open files for hours after "sign out everywhere" | As 10, and the link is made while the sign-in is held | no | `408e7ee` |
| 12 | Medium | A banned person went on filling the disk with parts of an upload begun before | A ban ends it. A sign-in that merely ran out does not (answer 46) | **yes** | `408e7ee` |
| 13 | Medium | With "Admins can act on other admins" on, an admin undid the owner's ban of another admin: demote, then unban | A banned admin's role is the owner's to change | **yes** | `408e7ee` |
| 14 | Medium | A helper code of a banned or former admin still let a machine in, except for call relays | Every code is worth what its maker is worth now | **yes** | `408e7ee` |
| 15 | Medium | A former owner who was banned came in again with an invitation they had kept | An invitation of somebody banned lets nobody in | **yes** | `408e7ee` |
| 16 | Medium | A word filter with "ban", switched on for private chats, shut a member out of their own DM for good, and nobody could lift it | Staff above them lift it from a report about something they wrote there | **yes** | `408e7ee` |
| 17 | Medium | A shared AI invite that is marked for a member opened that member's other paid bot to everybody | The account of an invite does not count as the member it is marked for | no | `408e7ee` |
| 18 | Medium | An unfinished request, also of a stranger, stayed for ever. A live backup waits for every request | It ends with the time limit (30 seconds; a file may take longer while it arrives) | **yes** | `408e7ee`, `db9ca57` |
| 19 | Low | A moderator took a room they are not shown out of its folder, and could put a room into it | Only its place in the order can still be changed | **yes** | `408e7ee` |
| 20 | Low | A hidden voice room was given away by its AI mark | The room inside looks as if it stood alone | partly | `408e7ee` |
| 21 | Low | A member who became the owner could never resume their own AI that the former owner had paused | Resume ends both pauses | no | `408e7ee` |
| 22 | Low | No AI app could be connected while the last sign-out lies ahead of the clock, as after some restores | The approval gets that later time | **yes** | `408e7ee` |
| 23 | Low | A Lore role change that "could not be saved" held until the restart; a damaged file was replaced without a copy | It is taken back; a copy is kept | **yes** | `408e7ee` |

The live version cannot be repaired piece by piece here: these repairs come with the update.

## Open: proved, not repaired

They need a decision, or are larger than this job, or belong to another chat. The first column is
how bad it is, in the reviewer's view.

| | What was seen | Careful way out |
|---|---|---|
| Medium | **Bot keys outlive a handover.** A former owner who kept a bot's key reads and posts with it, also after they are banned and after "sign out everybody". Live too | Tell the new owner at the handover, with the list of bots to renew. Do not switch bots off by themselves **Repaired on 23 December:** the new owner gets a notice and a list in Server Center › AI, until each key is renewed or they say "I know" |
| Medium | **Unused invitations and helper codes of a former owner** work on as long as that person is not banned. Live too | End them with the handover, as recovery codes are **Repaired on 23 December:** they end with the handover. "Private access" and LiveKit have no codes of their own; all are helper codes |
| Medium | **A room is announced before it can be hidden.** Everybody hears the name of a new room, and only then can its lowest role be set. Live too | Let the lowest role be chosen while making the room. Until then: neutral name, close it, rename it **Repaired on 23 December:** the lowest role and the AI mark are in the request that makes the room |
| Medium | **A damaged `admin_policies.json` cannot be repaired in the app.** The owner gets in, but no setting can be saved, bots are paused and nobody can join | "Start again" for the owner, with a copy kept and the strict values, as for `ai_spaces.json` **Repaired on 23 December.** |
| Medium | **Nine damaged small files keep the server from starting**, even the switch for volunteer boosting, and some errors do not name the file. Meant so for most of them | Name the file in every message and in the log; a damaged switch means off **Repaired on 23 December.** `volunteer_boosters.json` and `bot_post_policy.json` no longer stop the start |
| Medium | **One member who does not read holds everybody up for 5 seconds**, again and again, through a service they were given; an office conversion does it for as long as it runs (up to 30). Only with those switched on. Live too | Do not hold the gate while sending or converting **Repaired on 23 December:** nothing is held while sending or converting; rights are asked again afterwards |
| Medium to low | **A moderator reads the text of an admins-only room in Reports** once such a message is reported. "Moderators see every report" and "a room moderators must not see" were never decided together. Live too | Leave such reports to admins **24 December: they were.** The question behind the owner's answer 17 named messages from admin-only rooms; moderators go on seeing every report |
| Medium to low | **Hidden rooms can be counted.** Room numbers go up by one, and a hidden room answers 403 where a missing one answers 404. No names. Live too | The same answer for both, except for rooms whose role one can pick **Repaired on 23 December:** both answer 404 everywhere; the live events already did. The numbers of rooms stay, so gaps can still be seen |
| Medium to low | **A word filter with "flag" in private chats shows moderators the id of the DM**, which names both people. Off by default. Live too | Leave the id out for those who are not in the chat **Repaired on 23 December** |
| Medium to low | **The Rules overview names 8 damaged files; 16 others are silent** | Add them **Repaired on 23 December.** |
| Medium to low | **Failed, but it happened:** a bot whose key could not be saved leaves an account that keeps the name; push choices hold until the restart | Save first **Repaired on 23 December.** |
| Low | An app-less AI can be asked for Assistant work it can never begin; it waits until somebody cancels | Refuse it, or say so **Repaired on 23 December:** it is refused with the reason. An AI with a connected app is refused too, because no tool of such an app can begin a request |
| Low | The bot switch of a private chat changes nothing in chats made today, because each writer must confirm "server-readable" and a bot may not. With the switch off a bot can still label a stored file with the chat | Ask the chat's rule for the bot; ask the switch for the label **Repaired on 23 December:** the switch says so in words, and a label asks the switch. No bot can confirm "server-readable" |
| Low | A word filter in private chats still shuts people out of their own DM until staff lift it, and the lift needs a report. "Server rank gives no power in a DM" speaks against it; a test holds it as it is | Let a filter there only stop the message **Waits for the owner**, see the [closing page](../audits/2026-12-24-audit-closing.md) |
| Low | Time tells whether two others have a DM: about 65 millionths of a second, on the same machine. Album numbers can be counted as rooms can (for the album chat) | Refuse before looking **Repaired on 23 December** for the DM: refused before looking. Album numbers were as before. **Repaired on 24 December:** an album of a private chat answers outsiders like a missing one |
| Low | Any admin can change who receives donations, and can give themselves a service through a second account | The owner's word **Waits for the owner**, see the [closing page](../audits/2026-12-24-audit-closing.md) |
| Low | After a full disk was freed, writing stays refused until a restart, and nothing says so | Say it **Repaired on 23 December.** It says so. Writing still needs a restart, on purpose; two mistakes that lost data around it were found and repaired |
| Low | Only the database put back, with newer small files: account numbers are given out twice. The manual says to restore the whole folder | Skip numbers those files name **Repaired on 23 December.** |
| Low | An empty `blacklist.txt` lets banned people in; `[]` in `server_center.json` opens closed rooms. The server never writes such files | Treat both as damaged **Repaired on 23 December.** An empty ban list lets in the owner only |
| Low | `job_queue.json` and `web_push.json`, when damaged in certain ways, are replaced without a copy | Keep a copy **Repaired on 23 December.** |

## Suspected, not proved

| What | What would settle it |
|---|---|
| A request of the live connection (`/socket.io`) that never ends still holds up a live backup | Such a request during a backup **Proved (it held the backup up) and repaired on 23 December.** |
| Packing a Lore project for download holds up everybody meanwhile | A big project **It was true**, and every other Lore request held everybody up as well while its program ran. **Repaired on 23 December** |
| A signed Lore download link works up to an hour after a sign-out or a new bot key | A server with the Lore add-on **True** for a sign-out and a new bot key; a ban ended it already. **Repaired on 23 December** |
| `blob_registry.json` and `media_rooms.json` say "saved" when they were not | Make them unwritable, then upload **Proved and repaired on 23 December:** the answer says `notSaved`, the bytes are kept, and the list is saved again once a minute. |
| The experimental standby copy lacks some newer files (`upload_closings.json`, `ai_spaces.json.damaged`, `tailcat/`) | A run with two servers **Right, and added on 23 December** (of `tailcat/` only `keys.json`, which holds public keys and blocks). Tried with the receiver's own tests, not with two machines. |
| `GET /readyz` tells anybody the raw text of a storage error | A damaged store **Proved and repaired on 23 December.** |
| A blocked address of a proxy that the server does not know shuts everybody out | A run behind a proxy **True**, the owner included. **Repaired on 23 December:** the owner always gets in; the others are still shut out, and the log warns |
| When the payer of a marked bot is banned, it answers nobody, the owner included. Perhaps meant so | The owner's word **24 December: meant so.** Whoever is banned pays for nobody |
| The stored call list keeps somebody who was removed as "present" | What the app shows from it **Proved and repaired on 24 December:** they count as gone and keep no place |

## 1. Stops against doors

"shut": tried on a running server, open before the stop and refused after it. A number is the finding above that repaired it. "rule": meant to stay open.

### People

| Door | Room ban | Timeout | Mute | Role raised | Room deleted | Server ban | Signed out, password reset | Admin demoted |
|---|---|---|---|---|---|---|---|---|
| Chat, forum, wiki, gallery, albums, incidents: reading | shut | rule | rule | shut | shut | shut | shut | shut |
| The same: writing | shut | shut | shut | shut | shut | shut | shut | by the same check |
| Notes, own settings, stored files, a room's name and keeping time, begun before | not tried | not tried | not tried | not tried | not tried | 10 | 10 | 10 |
| Whiteboard | shut | shut | shut | shut | shut | shut | shut | shut |
| Upload in parts: end | shut | shut | shut | shut | shut | shut | shut | - |
| Upload in parts: next part | rule | rule | rule | rule | rule | 12 | rule | - |
| Signed file links | rule | rule | rule | rule | rule | shut | 11 | - |
| Live connection: what it still hears | nothing | reads on (rule) | reads on (rule) | nothing | nothing | cut | cut | nothing |
| Call relay and offers, both ways | shut | shut | sending shut | shut | shut | shut | shut | - |
| `/ws` | "access lost" | hears call state | hears call state | silent | silent | closed | closed | - |
| Invitations and helper codes in hand | - | - | - | - | - | 14, 15 | - | 14 |
| Saved password proof | - | - | - | - | - | useless | useless | shut |

Being removed from a group in the middle of a call: nothing heard, nothing readable. A voice kick may be followed by joining again (rule).
There is no route that switches a person's account off; every sign-in asks for it. Push recipients, Lore tokens and private access were only read.

### AIs

| Stop | Bot key: writes | Bot key: reads | AI app of a member | Whole-server invite | Project invite |
|---|---|---|---|---|---|
| New key, switched off, banned from the server | shut; begun before: 10 | shut | gone | gone | gone |
| All bots paused | shut | shut | tools shut, sign-in kept | tools shut | tools shut |
| Timed out | shut | rule | as its keeper | as the member | as the member |
| Room ban, role raised, human space, taken out | shut | shut | room shut | room shut | all shut |
| Keeper or member banned, or signed out by staff | - | - | shut, also after the ban is lifted | the same | the same |
| Keeper paused it, or the owner | - | - | tools shut | - | - |
| Handover | open, but listed for the new owner, see "Open" | open, listed | pause stays: 21 | the old owner's app ends | read only |

Project requests already begun stop at the next step after eight stops: share withdrawn, mark moved, payer banned, asker banned, role
raised, human space, bots paused, bot taken out. Of 250 writes of an AI around a ban, none was stored after the ban was answered.

## 2. Who learns what

Seven people had their live connection open while about 75 things were done, and everything each received was searched for words and ids
that were not theirs. About 400 answers were searched the same way, and about 80 routes and 48 events were asked for "not there" and "not for you".

| Secret | Guest | Member | A member's AI | Owner's bot | Moderator | Admin |
|---|---|---|---|---|---|---|
| Name and content of a hidden room | shut | shut; since repaired also while it is new | shut | shut | open for a reported message | may |
| That a hidden room exists | gaps in the numbers | gaps in the numbers | shut | gaps in the numbers | gaps in the numbers | may |
| Who has a DM with whom | shut | shut | shut | shut | shut | the same |
| Text of private chats | shut | shut | its keeper's own | shut | what a participant reported | the same |
| Reports and who made them | shut | own | - | shut | all but about themselves | the same |
| Reasons of bans and timeouts | shut | shut | shut | shut | may | may |
| Whose AI it is | shut | may (decided) | "a member's AI" | shut | may | may |
| Who pays for a bot | shut | the payer | - | shut | shut | shut |
| Requests for an AI, private access, staff resets | shut | own | - | shut | shut | private access only |

The log file held no token, password, chat text, DM id or keeper. It holds the reason of a server ban in plain words.

## 3. Power

All rows that say REVIEW in the [matrix](../audits/2026-11-authorization-matrix.md) were decided; none is a hole. The production routes among them were called
as nobody, guest, bot, member, moderator, admin and owner. For helper programs, Lore, the Anchor and some events the check was read, not called.

| Rows | Who may | Where it is asked |
|---|---|---|
| `/admin/network-health`, `/admin/server-rules` | owner, admins | `admin_auth` |
| `/admin/payments/blocks` | owner, admins on lower ranks | `admit_payment_admin`, `may_act_on`, `may_lift_block` |
| `/auth/recover` | whoever holds a living code of an account that is not banned | `recovery_codes::recover`, `handle_recover` |
| Operator commands | the machine itself with the secret, on the separate port only | `operator_auth`, `refuse_operator_paths` |
| Health, setup status, public metadata, pictures of the app | anybody; no room, name or address in them | by content |
| Helper and node routes | a paired machine with its own secret | `authenticate_node`; joining: finding 14 |
| Socket events | a signed-in account, then the room and rank | `resolve_identity`, `require_socket_channel`, `outranks` |

Held: 28 settings keys (an admin gets 403 on the 17 that are the owner's, also with odd spellings), about 25 staff actions of an admin on an admin and of staff on the owner, with
the switch off and on, extra fields in requests, the id of one room used through another, somebody else's password proof, the Assistant in a Project one is not in.

## 4. At the same time

The order that must hold: names (`GRANTS`) → membership gate → sign-ins (revocations) or the bot's key → owner → members' AIs → bot list. The retention lock comes before a room's gate. `server_center` comes before the settings file.
Two rules follow, and the hangs broke them:

- **An event keeps the sign-in it checked until it ends.** So nothing in it may wait for the membership gate afterwards. A last step that must wait uses `scoped_socket_event_then`.
- **Nothing asks for the sign-ins twice.** `is_token_revoked` uses the proof the event holds.

| Path | Takes, in this order | |
|---|---|---|
| Ban, sign-out, role change | gate (writing) → sign-ins (writing) | right |
| Delete a message with files, big DM, role reaction | sign-ins → gate | was wrong: 1, 3, 4 |
| Open a chat with one's own AI | gate → sign-ins → sign-ins again | was wrong: 5 |
| Owner settings with a password | settings → sign-ins | was wrong: 6 |
| Report rule | server center → settings | right |
| Call routes | gate → the network | was wrong: 2 |
| Service bridge, office conversion | gate → the network or a program | open, see above Since repaired: gate, let go, the network or a program, gate again |
| Handover, recovery | codes → sign-ins → owner | right |

**Stress.** A real server with about 30 accounts did all of it at once for 5 minutes: bans, room bans, timeouts, new bot keys, AIs answering each other, pauses, requests for AIs, uploads and their closing,
ownership going back and forth, rooms made, closed and deleted, sign-outs, private chats, boards, voice, reports, settings. On the repaired server, merged with everything new: no hang, no error of the server itself, slowest
answer 2.3 seconds, memory from 122 to 182 MB and flattening. After a restart it had the same rooms and owner, and the banned person stayed out. 500 files deleted against 471 bans: no hang; before the repair it stood still after 11 seconds.
One earlier run, while the machine also compiled, had a chat answer that took more than 10 seconds. It did not come back in two later runs and is not explained. Notes and posts of bots were thin in these runs.

## 5. The small files

43 files, seven kinds of damage each, on a running server. Every file of the live version opened in this one, back in the live one, and forward again.
No file was replaced by an empty one except the two in "Open". An encrypted backup and its restore carried every small file that was there.

| What wins when it is damaged | Files |
|---|---|
| The careful side; the owner repairs it in the app | `addons`, `upload_links`, `ai_spaces`, `bot_ai_sponsors` |
| The careful side; repair by hand | `admin_policies`, `bot_requests`, `conversation_*`, `file_offer_policy`, `join-invites-v1`, `staff-password-resets-v1`, `voice_*`, `service_endpoints`, `e2ee_state` (nobody writes meanwhile), `tailcat/keys` |
| The server does not start | `bots`, `server_center`, `channel_retention`, `node_registry`, `bot_post_policy`, `ai_connections`, `upload_registry`, `volunteer_boosters`, `blacklist.txt`, `jwt_secret` |
| Starts with an empty list, does not save over it | `blob_registry`, `media_nodes`, `media_rooms` |
| Starts empty | `lore_roles` (a copy is kept now), `job_queue`, `web_push` |

## 6. The owner is never locked out

All at once and after a restart: rules to acknowledge, raid mode, an admins-only room, a human space, word filters with timeout and ban, joining closed. The owner signed in, read, wrote and
changed rules. The same with a room ban or timeout from before, a clock 400 days off or in 1972, eight files damaged while running, and nine wrong passwords from the owner's address.
The one way that did lock the owner out was the server ban (8). An address ban written into the file by hand does too; nothing in the app writes one.

## 7. What changes by itself on the day of the update

One set of data was made on the live version, copied, and asked the same 250 questions by the live version and by this branch. The list is in
[Backup and recovery](../deployment/BACKUP_AND_RECOVERY.md#what-changes-by-itself-with-the-update-of-december-2026), where people look before an update.

## Chosen without asking

- An invitation or a code of somebody **banned** is worth nothing. One of a former owner who is not banned still works, because the new owner may not want to lose invitations already sent.
- A deleted message cannot be reported by anybody, the owner included. Somebody who insults and deletes at once can therefore not be reported by that message.
- The owner is let in although a ban line names them, also one written into the file by hand. Three older tests expected a refusal; they now use another account or expect the owner to get in.
- The check of who made a helper code now covers every kind of helper. An older test said "other powers are not checked".
- The sign-in is asked again at the end of every request with a body, not only on the routes where the hole was shown.
- Album numbers, relay passwords and the desktop app were left to the chats that work on them.

## Not looked at

Lore over HTTP, a real LiveKit, a real AI app or model, a real push, a real phone, the desktop app, Windows, a release build, the hot checkpoint and the desktop restore as a run, the standby copy, a real private network, payment files, Steam,
the field pilot, volunteer boosters while running, a presentation while running, and the screens of the app (nothing in the app was changed).

## Tests

Server, on the code merged with the audit branch at `bcd2dec`: 2299 passed, 13 failed, 16 ignored. The 13 are, by name, the ones that always fail in this kind of sandbox (no IPv6, root user, no built app in the server).
With the Lore add-on: 920 passed, 5 failed, all five among the 13.
Frontend: 4338 passed; the one failure is the file that needs the package `xlsx`, which cannot be downloaded here. The other packages of the workspace, the browser checks and the terminal client were not run.

## The review of the repairs in "Rooms and handovers"

An independent AI agent attacked those repairs (hidden rooms, handovers, waiting, address blocks). It found no way to keep power after
a handover and no way to lock the owner out. It proved five smaller things, all repaired with a test:

- The file store named the private chat or hidden room of a file to anybody who had the same file (older).
- A chat linked to a hidden Lore room named that room and its folder to everybody in the chat.
- A moderator could tell an admins-only room from a missing one by moving rooms in the list.
- One person with Lore rights could push everybody else's Lore changes back by sending many.
- A blocked address was not recognised in its IPv6 spelling (`::ffff:…`) (older).

Left: a crash in the moment between storing a new hidden room and its role leaves it open (read, not tried; in `SECURITY-MODEL.md`).

A second look at these repairs found four small leftovers, repaired the same way: a deleted hidden room was named again by a stored file or a Lore link;
people lost the name of their own upload once they were out of its room; an attempt to put a file into Lore told that a chat is linked
to a hidden room; and a moderator could check a guess about which hidden room one of their rooms stands in. Since then a list of moved rooms with one room in
it that the sender is not shown is refused as a whole. Two older tests let a moderator move such rooms; they now use somebody who sees them.
