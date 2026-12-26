# The joined result, attacked once more

Date: 24 December 2026. Branch: `claude/final-review`, from `claude/bold-pasteur-gfch5s` at `50d45c9`. Looked at: everything added
after `72edfaa`, the start of [the last whole review](../plans/2026-12-23-whole-branch-review.md). In `main` since 24 December, live since 26 December.
AI agents attacked it on local servers with made-up accounts and repaired it. **No person has reviewed it.**
"Live" means the version that runs today, `f66c6aa`. A finding is only what was seen to happen. What was only read is "suspected".

## In plain words

About a dozen AI chats built this in parallel. Each part was checked alone. This page is about what goes wrong when they meet.

- **The worst: the whole server could still stand still for good.** It took one connected AI that answers in a chat, while people write and
  somebody signs in. After 3 to 9 seconds nothing answered any more, and only a restart helped. The live version has the same
  order in its code. A second way stopped all chat messages: two bots at work while you give any bot a new key. Both are repaired.
- **A file could be lost that was still wanted.** When both people deleted their private chat, its files were erased from the disk, also when one of
  them had been forwarded to a room or stood on a wiki page. This happened with your switch for erasing *off*. Live does not do
  this; it would have come with the update. Repaired.
- **The next person on the same computer saw things of the one before:** a private picture as the start page, the names of hidden rooms and
  of chat partners, and what was open in the reader and the 3D viewer. Live has it too. Repaired.
- **Nobody found a way to lock you out of your own server**, also with several things broken at once.
- **Nobody found a way to read a room or a private chat they may not open, to become an admin or the owner, or to keep power after a handover.**

To learn from: a *deadlock* is two people in a narrow door, each holding what the other needs. The cure is a fixed order: everybody takes the keys in the
same order, or puts down what they hold before they wait. One place in the code did it the other way round.

## Findings that are repaired

Each has a test that failed before the repair. Commits are on this branch.

| | How bad | What happened | Live too? | What holds now | Test | Commit |
|---|---|---|---|---|---|---|
| 1 | Critical | A connected AI answers in chat (also when the answer is refused), people write, somebody signs in or out: the whole server stood still for good. `/livez` still said "alive" | the same order is in its code; not run there | Whoever holds the lock for how long messages are kept never waits for a sign-in or a key: it tries, lets go and begins again | `an_answer_of_an_ai_never_waits_for_a_sign_in_while_it_keeps_messages_waiting` | `6e585c1` |
| 2 | High | A bot writes in a group with bots allowed, another bot posts, the owner renews any bot key: nobody could send a message in any room | no: the group switch is newer | As 1 | `two_bots_and_a_new_key_do_not_stop_everybodys_messages` | `6e585c1` |
| 3 | High | Both people deleted a private chat: a file of it that was forwarded to a room or stood on a page was erased from the disk, with the owner's switch off | no: new with the update | A file used outside the chat stays and opens. The others go, as before | `a_deleted_private_chat_takes_no_file_that_is_used_elsewhere` | `6e585c1`, `2a44d95` |
| 4 | Medium | With the switch on, a file went although another message showed it, when that message had a whole address (`https://…/uploads/x`) or a slash too few or too many, and the server had been restarted | no: nothing is erased there | Every way a message names a file counts as a use | `an_attachment_with_an_unusual_address_keeps_the_file_after_a_restart` | `6e585c1`, `3cf351e` |
| 5 | Medium | A private file opened in a tab was kept by the web app as its start page, with its signed address, also after the sign-out. Without a connection the next person saw it instead of Wabi | **yes** (read) | Only the app is kept. What an older version kept is thrown away | `leftForNextAccount.test.ts` | `b822dd9` |
| 6 | Medium | After a sign-out the next person in the same tab saw the names of rooms (hidden ones too) and chat partners of the one before, until their own list came | **yes** (read) | Forgotten at the sign-out | the same | `b822dd9`, `ef17461` |
| 7 | Medium | The same for what was open in the reader and the 3D viewer, with its content. By the same test also Lore files and the names of sent files | **yes** (read) | Forgotten at the sign-out | the same | `b822dd9` |
| 8 | Medium | An ordinary stop of the server cut off a Lore change after 4 seconds: the file was in the project, and no list of changes knew it | no: it waited for every request | The stop waits up to 60 seconds for the change that runs and begins no other | `a_stop_waits_for_the_lore_change_that_runs_and_begins_no_other` | `6e585c1` |
| 9 | Medium | Files of breakout rooms opened on after the rooms were closed. Those of every other deleted room do not | yes, for every deleted room | They close like the others | `closing_breakout_rooms_closes_their_files` | `6e585c1` |
| 10 | Low to medium | Somebody on a direct call pressed "call" on a second device: "busy" silenced the running call, and nobody was told | partly | Only the second device hears "busy" | `a_second_device_that_hears_busy_does_not_end_the_running_call` | `6e585c1` |
| 11 | Low to medium | When the owner said "go on without the missing file", the devices of everybody else stayed shut out of private access until the next restart | no | They come back at once | `devices_come_back_when_the_owner_goes_on_without_a_missing_file` | `6e585c1` |
| 12 | Low | An AI that may not open the albums of an encrypted group could read what people wrote about the pictures in them | yes, and the albums too | Refused like the album | `a_group_with_an_ai_account_is_encrypted_without_it` | `6e585c1` |
| 13 | Low | A deleted gallery work came back when an edit was saved at the same moment (9 of 60 tries) | the same code | They take turns | `an_edit_at_the_same_moment_does_not_bring_a_deleted_work_back` | `6e585c1` |
| 14 | Low | A theme asked for before a sign-out dressed the next person, and could be saved as theirs | **yes** (read) | A late answer is dropped; the same for the side bar | `leftForNextAccount.test.ts` | `b822dd9` |
| 15 | Low | Somebody banned while their Lore change ran still got its answer. The security document said they do not | not comparable | They do not | `a_change_that_a_ban_overtakes_is_finished_and_not_answered` | `6e585c1` |
| 16 | Low | A settings file made and lost within a minute was not missed at the next start, so a closed room was open | no | An ordinary stop notes it. Only a crash in that minute is left | `a_stop_notes_the_settings_files_that_were_made_in_the_last_minute` | `6e585c1` |
| 17 | Low | Two wrong sentences for the owner while a file is missing: "this account is banned" at a handover, and only "check the logs" after the file was put back | no | The true reason, and what to do | `a_handover_while_a_file_is_missing_says_what_to_see_to`, `a_file_put_back_while_the_server_runs_is_not_written_over` | `6e585c1` |
| 18 | Medium | The new limit for live events: 19 accounts that filled the common queue, and refilled it without a pause, had every message of everybody else refused (30 of 30), staff actions over the live connection too. Nobody could get around it but by a ban over the web pages | no: new | Each account has a small share that the common limit cannot take: 256 KB, or one saved board | `what_waits_has_an_end_in_number_and_in_bytes_and_gives_its_place_back` | `9f3f367` |

"Read" in the third column of answers: seen in the code of the live version, not tried there.

## Open: proved, not repaired

Another chat (branch `claude/last-nine`) works on this table and the next one.

| | What was seen | Careful way out |
|---|---|---|
| Low | **A clock that was wrong hides an old bot key.** The list of keys a former owner may still have compares times. A bot made while the clock was three days ahead was not in it, and its key went on working | At a handover, note which keys exist, and list the ones that are still the same. That needs no clock, but changes a small file. Until then: after a handover on a server whose clock was wrong, renew every bot key |
| Low | **After a restart open breakout rooms no longer follow their voice room** when you change how long its chat is kept. Set to Live, the breakout stayed at 7 days | See question 1 |
| Low | **One member who reads very much in Lore makes the changes of others wait.** With 100 reads at once a change took 5 seconds instead of a quarter. Nobody outside Lore waits, and before this branch everybody did | One or two reads of each account at a time |
| Low | An attachment that some other program stored with a whole address is not closed when its message is deleted. The app writes short addresses | Shorten this server's own addresses when a message is stored |

## Suspected, not proved

| What | What would settle it |
|---|---|
| While the server waits for a missing settings file, connected AI apps are told that their sign-in is over, and members have to allow them again | One AI app sign-in, take the file away, restart, refresh the sign-in |
| In the same time a temporary guest's app ends their visit, and they have no password to come back with | A guest in a browser over such a restart |
| A former owner's saved setting that already waited lands just after the handover. The moment is very short | A test that holds the settings lock |
| Many large Lore uploads at once fill the folder for temporary files: each waiting one keeps its file there, up to the size limit of Lore | Large files on a small disk |
| A file that a kill, not a stop, left in a Lore project goes into the next person's snapshot under their name | The real `lore` program |

## Tried and held

**Rooms and private chats.** As guest, member, moderator, admin, owner, bot, banned, timed out, just signed out: paging back, jumps and pins; places in
a room given from another room; what somebody deleted for themselves; one vote for each account and one for all AIs of a member; the order of albums; new rooms with
a lowest role, asked for 384 times while they were made; breakout rooms; an encrypted group with an AI in it; the calls of two others.

**Standing still.** Each new place that takes one of the locks was read and put in a table; the order that holds is now in
[`SECURITY-MODEL.md`](../SECURITY-MODEL.md#the-order-of-the-locks). A real server did deletes, reports, votes, album orders, bans, new keys, handovers, new rooms and settings
at once for 90 and 85 seconds: nothing hung, no error of the server, slowest answer 3 seconds, the same data after a restart. This run left out connected AIs and bots in
groups, because those stood still by themselves (1 and 2).

**Loss.** With the switch on, a file named in a gallery, a forum, a wiki page, an incident, an album, a board, a profile picture, an edited message, the rules
or a theme stayed. Six rounds of killing the server during deletes: every start worked, no wanted file was missing. 72 races between a delete and a new use: none lost.
The database: four kills and two stops while writing, a full disk five times, a wrong and a missing key, rebuilt from its log: nothing that was confirmed was lost.

**You, locked out.** All eight watched files gone and three others damaged; a blocked address, a missing file and an old sign-in at once; an older database under newer files; the clock 400 days ahead and in
1974; a new owner who was banned, timed out and below the room's role; 60 wrong passwords from your address (you wait 30 seconds). You got in each time.

**Power.** Six handovers back and forth while the former owner made invitations, helper codes and recovery codes without a pause: none of them worked afterwards.
Admins on other admins, their AIs and yours, with the switch off and on. The rules for AIs (pause of all bots, human spaces, timeouts) hold at the new door for votes.

**The web app.** Files shared from a phone, also sent by another website; 25 late answers of one account given to the next; 11 hostile messages and three hostile files; no code or font from another host;
no token or signed address in the console. **Lore:** odd names and paths, rights lost in the middle, signed links.

**The other chat's work** `claude/close-findings` (limits on live events, names of today, albums). 1500 messages waited in line when their writer signed out: none was stored afterwards. The wait
comes before any lock, so it cannot meet the locks above. One account cannot hold up others; many together could: 18. The app's new retry at sign-in was read only: it asks for the app's files,
less and less often, and for nothing of an account.

## Questions for you, with advice

None is urgent.

1. **Should every voice room inside a voice room follow how long that one keeps its chat?** After a restart the server cannot tell a breakout room from a room somebody put there on
   purpose. *Advice: yes when it gets shorter, no when it gets longer.* Until then: close breakout rooms before a restart.
2. **Should an open report also keep the files of a private chat that both people deleted?** Today it does not; for a deleted message it does. The person who reported it
   has deleted the chat too, and the report keeps the words they handed in. *Advice: leave it.*

## Chosen without asking

- A file of a deleted private chat that is used elsewhere stays, as for deleted messages and rooms. The other way would break things people still look at.
- A stop waits up to 60 seconds for a Lore change. `docker-compose.yml` gives the server 90 seconds for that (`stop_grace_period`); a stop is usually over in a few seconds.
- An AI's answer gives up with "the server is busy" after 200 tries, instead of waiting under the lock.
- A sign-out also forgets what was open on this device only and never sent, such as a file in the reader. It has to be opened again.

## Not looked at

A real phone, the desktop app, Windows, a release build, a real LiveKit, a real AI app or model, the real `lore` program, real private access, payments, standby and replication, helper programs while they run, office documents
while they are changed, group calls, data really written by the live version, switching between two servers in one tab, VR.

## Tests

- **Server, all of it, with the Lore add-on:** 2660 passed, 6 failed. Three always fail in this sandbox (no IPv6, signed in as root). Three were from this
  work: one showed a mistake in repair 3 (the chat's own album counted as a use outside it), two were mistakes in new tests. All are repaired. The audit session
  found the mistake in repair 3 by itself at the same time (`b35dbb7`). The whole run on the state merged with the
  audit branch at `7552f41`: 2684 passed, 3 failed, the three of the sandbox. Repair 18 came after it: its own test and three files about live events pass, and on a real server 30 of 30 messages arrived under the same flood.
- **Database:** 1036 passed, none failed. A first version of repair 4 was too wide; an older test caught it.
- **Without the Lore add-on:** it compiles, tests included; they were not run that way.
- **Web app:** all pass except the file that needs the package `xlsx`, which cannot be downloaded here. The type check has its four known errors for the same reason.
- **Helper scripts:** all pass after one new test was moved to a file that GitHub's checks run.
- **The repaired server for real:** the two scripts that made the old one stand still after 2 to 9 seconds ran for 60 seconds each without a stop, and the forwarded file of repair 3 was still there.
- **A real browser**, with the repaired app: findings 5, 6, 7 (reader and 3D viewer) and 14 are gone. It also showed that the first version of repair 6 did nothing although its test passed; that is
  repaired and its test now looks at the right thing. Lore files and the names of sent files were tested without a browser.
- Not run: `power-loss`, the container install, the other browser checks of the repository.

## The last nine

Date: 24 December 2026. Branch: `claude/last-nine`, from `claude/bold-pasteur-gfch5s`. In `main` since 24 December, live since 26 December. This is the end of the two tables above,
"Open: proved, not repaired" (1 to 4) and "Suspected, not proved" (5 to 9). Built and attacked by AI agents. **No person has reviewed it.**

**In plain words.** Four things were known to be wrong, and five were only a suspicion. For each suspicion a test was written that does exactly what was feared.
All five really happened, so all nine are repaired now. For each there is a test that failed on the old code and passes on the new one.

- **The one that mattered most was worse than suspected (6).** If the server started without one of its settings files, only you got in, as intended. But every guest was
  signed out for good at once, and a minute later their account was deleted. Now everybody else hears "come again later", and goes on with the same sign-in afterwards.
- **Your rules hold more strictly.** What is said in a room inside a voice room is not kept longer than you allow above it (2). A setting that the former owner was still
  saving cannot land after you took over (7).
- **One busy person no longer holds up the others in Lore** (3), and no longer fills the disk (8).
- **Nothing stored was changed.** Messages from before keep the address they were stored with; see 4 for what that means.

To learn from: three of the nine are the same mistake. The server asks "may you?", then has to wait, and then acts on the old answer. The cure is always the same: wait first, ask afterwards.

| | Point | What was found | What holds now | Test | Commit |
|---|---|---|---|---|---|
| 1 | A clock that was wrong hides an old bot key | As described | A handover notes which key each bot has, by when it was made. That time is used as a name and never compared with a clock. No key and no hash is written. A note from before is read by its time, as until now. An older version starts with the new file as with any it cannot read (from its code, not run), and says: give each bot a new key | `a_wrong_clock_hides_no_old_bot_key_and_no_note_holds_a_key` | `971ee46` |
| 2 | Open breakout rooms no longer follow after a restart | As described | Every voice room inside a voice room follows when the outer one keeps messages shorter than it does. Longer above changes nothing below. Until a restart breakout rooms follow both ways as before, except one that somebody gave its own time | `open_breakout_rooms_follow_a_shorter_time_also_after_a_restart`, `a_voice_room_inside_another_is_only_ever_made_shorter`, `a_breakout_room_made_shorter_by_hand_stays_so` | `969181d` |
| 3 | One member who reads very much in Lore | A change waited for 40 of 40 reads | Two reads of each account at a time. The others wait, hold nothing, are not refused, and are asked for their rights when it is their turn | `many_reads_of_one_person_do_not_push_back_somebody_elses_change` | `446ecde` |
| 4 | An attachment with the whole address of this server stays open | As described | It is stored with the short address and closes with its message. "This server" is the address the sender's program connected to, and the file has to be one of this server. Everything else stays as written | `a_whole_address_of_this_server_is_stored_short_and_closes_with_its_message` | `3583103` |
| 5 | Connected AI apps are told that their sign-in is over | **It happened** | They are told "temporarily unavailable" and go on afterwards. A sign-in that really ended is still told so | `a_missing_settings_file_ends_no_sign_in_of_an_ai_app` | `ba7a58e` |
| 6 | A guest's app ends their visit | **It happened**, and the server also signed out all guests for good and deleted their accounts | Nobody is signed out or deleted for it, and guests have five minutes to come back. Also seen in a real browser: the guest came back by themselves | `nobody_loses_their_sign_in_while_the_server_misses_a_file`, `a_guest_has_the_time_to_come_back_after_the_file_was_put_back` | `ba7a58e` |
| 7 | A former owner's setting lands after the handover | **It happened** | A handover waits for settings that are being saved, up to 20 seconds, and then asks you to try again. Settings that come during it are asked afterwards who the owner is. A reset and a recovery wait 5 seconds and then go on, so that nobody is locked out | `a_setting_that_waited_over_a_handover_is_not_saved_after_it` | `cd50c5c` |
| 8 | Many large Lore uploads fill the folder for temporary files | **It happened**: 14 uploads, 14 files | Two of each account at a time; the others wait before their file is received | `uploads_that_wait_do_not_fill_the_disk_and_none_is_lost` | `446ecde` |
| 9 | A file that a kill left in a Lore project goes into the next person's snapshot | **It happened** with a stand-in program, and also without a kill when a commit failed once | A change is noted before it begins. What was cut off is finished before the next change, under the name of the person who made it, and the list of changes knows it | `a_change_that_a_kill_cut_off_does_not_go_into_the_next_persons`, `a_change_whose_commit_failed_does_not_go_into_the_next_persons` | `6635139` |

**Attacked once more.** Another agent read the seven repairs and looked for new holes. It found no standstill, no way to more rights and no way to lock you out, but these weak places. All are
repaired in `efea77a`. Most have a test now, but these tests were not run on the code before the repair, and the points about a file sent from a chat and about new rooms were only read:

- An upload that waited at the door held up every live backup (3, 8). Now a backup does not wait for it.
- A file sent from a chat to Lore that failed before it arrived could later be listed as an upload (9). It is compared by its content now.
- An upload meant for a review could have been finished without the review (9). It is given up and has to be sent again.
- A breakout room with its own time could be made longer after the voice room once had the same time (2).
- Bots were still told "wrong key" while a file is missing (5). A former owner's new room was not covered by the handover (7).

**What stays as it is**

- **Attachments stored with a whole address before this repair:** they still count as a use, so nobody else's file is lost. But **their file stays open when the message is deleted.** The same
  holds where a proxy hides the address (`Host`) from the server, and for an address that a bot writes into its text.
- **The real `lore` program was not tried (9).** It is in another repository that this session may not reach. The stand-in keeps a list of staged files and puts all of them into the next commit.
- While the Lore program refuses a file again and again (9), the next person's commit can still take it along. The list of changes names the right person as soon as it works again.
- The breakout rooms, the handover and the waiting were tried with made-up accounts on local servers, not with real devices.
- Seen while reading, not touched: a Lore download keeps its temporary file until the receiver has read it, so many slow downloads can fill the same folder.
- With 8, each account can still have two files waiting, each up to the size limit of Lore (1 GB unless you change it).

**Chosen without asking**

- Where the page and the code left room in 2, the side that keeps less was taken: a voice room inside also gets shorter when the outer one gets *longer* but still keeps less than it.
- "At a time" is two for uploads too, so that one can arrive while the other is stored.
- A Lore change whose commit failed is finished later although its sender saw an error: the file was in the project already.

**Tests**, after the merge with the audit branch at `04f56fa`:

- **Server without the Lore add-on, with the built web app:** 2507 passed, 3 failed. These three always fail in this kind of machine (no IPv6, signed in as root).
- **Server with the Lore add-on:** 2686 passed, 14 failed: the same three, and eleven that need the built web app, which was missing in that run. All eleven passed in the other one.
- **The Lore add-on itself:** 74 passed. Its 8 checks against the real program were not run.
- **Helper scripts and documents** (`scripts/tests`): 735 run, none failed, 160 of them skipped here.
- **A real browser:** only the guest of point 6. The web app was not changed.
