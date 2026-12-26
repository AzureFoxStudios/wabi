# Read by nine who had not built it

Date: 25 December 2026. Nine AI agents who had not written any of this code read what changed between `f66c6aa`, the version that is
live, and `638e0ee9`, the newest state of `main` on that day. Each read one area: starting and hosting, the web app, memory and
standstill, rooms and private chats, signing in and settings, the database, bots and AI, files, calls. Other agents then repaired what
they found, and others again checked the repairs, twice. **This is a review by AI agents and no independent security audit. No person has reviewed it.**

## In plain words

- **27 findings: 3 high, 13 medium, 11 low.** 8 were seen to happen, the other 19 were followed through the code. 13 are new since
  the live version, 13 are in the live version too, for one it is not known.
- **21 are repaired, 5 wait for the owner, 1 was no fault.** All of it is live since 26 December.
- **The three serious ones** were all in the version that was live until 26 December too: the app never opened in a browser without notifications, as an
  iPhone's is said to be, and one member could slow every message down with reports or fill the server's memory with wiki and forum text.
- **Somebody banned from a private chat** could still see changes to old messages there (rooms-1). No other way to read a room or chat without
  the right was found, and none to gain a rank or to lock the owner out.

## What was found, and what became of it

| | How bad | What happened | Live too? | What became of it |
|---|---|---|---|---|
| web-1 | High | The app stayed on its start screen for ever in a browser without notifications | yes | Repaired (`95bcb8fe`), and it opens over plain `http` and with cookies blocked too (`8cbd6ec2`) |
| S1 | High | One person could send reports without end, and every chat message had to read them all | yes | Repaired: limits, and messages no longer read the reports (`7415aa33`) |
| S2 | High | One person could write wiki pages and forum posts without end, and all of them stay in memory | yes | Repaired: a limit for each page and for each hour (`89e60791`) |
| apps-1 | Medium | `launch.sh` wrote an existing `.env` anew when only `frontend/.env` was missing: own lines gone, everybody signed out | no | Repaired (`42a53431`) |
| web-2 | Medium | When the safety rules could not be loaded, the form was empty, and saving it deleted them all | yes | Repaired, here and in three more places (`aa688499`, `917a92f3`) |
| web-3 | Medium | What was drawn on a whiteboard without a connection disappeared without a word | yes | Repaired (`a7a8a864`) |
| S3 | Medium | Opening a private chat that was still being erased held up the whole server | no | Repaired (`fa12a6fb`) |
| S4 | Medium | All shared documents waited for one lock, and signing in waited with them | yes | Repaired (`b5765345`) |
| WDB-1 | Medium | After somebody adds a picture to an album, the live version may refuse to start when it is put back | no | The owner decides, see below |
| AI-1 | Medium | A bot's second post to the same call was refused, so "I am on it" and then an answer did not work | no | Repaired: up to five posts (`3b075e02`) |
| AI-2 | Medium | A forum in which mostly bots write closed to all bots right after the update | no | Repaired with ways out: a member's reply, and a switch of the owner (`b42efcbe`, `4be3703b`). Threads from before the update still count, so [the update](../plans/2026-12-24-update-rehearsal.md#what-to-do-in-order) has a step for it |
| AI-3 | Medium | AIs begin to answer each other in rooms that are already marked as AI space | no | The owner decides, see below |
| A | Medium | Erasing a private chat could take a file whose closing was not saved, and then the server did not start | no | Repaired (`79a20914`) |
| calls-1 | Medium | A direct call through the server went silent after a lost connection and still looked connected | yes | Repaired in the app (`106bc820`, `2fc6b3c1`). After a restart of the server, a hang-up in a call from browser to browser reaches the other side only after about a minute; in a call through the server at once |
| calls-2 | Medium | A phone could ring for ever after a short loss of connection, and a late "no" could end the call taken on another device | yes | Repaired: 45 seconds at most (`2da65992`, `5357e0fc`) |
| calls-3 | Medium | After a call taken from a voice room the microphone button there showed the wrong thing | yes | Repaired (`3058f402`), with two faults found on the way: the voice room heard the call, and the microphone stayed on after hanging up (`92ea5042`, `020b7ddb`) |
| web-4 | Low | Unsent text in a window of its own was lost when the window was put back | not known | Repaired (`8e71a50d`) |
| web-5 | Low | In New Zealand a card's date moved a day back at every save | yes | Repaired (`c7bd7611`). Dates that moved already stay as they are |
| S5 | Low | Two locks seemed to be taken in opposite order | no | No fault: the order is right. It is written down and tested now (`4323f52f`) |
| rooms-1 | Low | Somebody banned from a private chat still got its edits, reactions and pins | no | Repaired (`3e4986cc`) |
| rooms-2 | Low | A message from the terminal client reached nobody's open app and woke no phone | yes | Repaired (`69800650`) |
| signin-1 | Low | A setting whose saving began before a ban was still saved after it | yes | Repaired (`440a0e9f`) |
| WDB-2 | Low | The check of a backup can refuse a good one | no | The owner decides, see below |
| AI-4 | Low | A word filter timed out or banned a bot, and any member could bring a bot to that | no | Repaired: the post is refused and reported, nothing more (`bb754a43`) |
| AI-5 | Low | Bots in private chats that exist already can no longer write notes, boards or files there | no | The owner decides, see below |
| B | Low | The files of a reported private chat are erased when both people delete the chat | no | The owner decides, see below |
| calls-4 | Low | Somebody thrown out of a voice room could go on showing their screen from browser to browser | yes | Repaired (`b8432a4d`, `7aded4bd`) |

"Live too?" is what the readers read in the code of `f66c6aa`, which was live until 26 December; most of it was not tried there.

## What the repairs and their check found on top

- **After the first round, repaired:** a second report of a message was thrown away also when it said something new; reports by word filters had no limit;
  a report kept less of a message than a message can have; the new refusals were only in English; a drawing was lost when saving took long;
  a phone went silent when its connection changed; and on a paint layer of a whiteboard only the last stroke was kept.
- **After the second round, repaired too.** Serious: when two people painted the same layer of a whiteboard and one left or lost the
  connection, strokes could be lost or moved for everybody, or the layer was there twice (`07f38ed3`). This needs the new app: a tab that is still open from
  before the update stores only its own last stroke, so everybody should reload. Small: something erased on a board could come back after
  a slow save (`847f21dc`); a group call stopped ringing when the only device lost its connection for a moment (`a309dfa6`); a phone rang again
  after a "no" without a connection (`355c5b38`); and staff got no hint that more is not listed when
  20 word filter reports of one person were open before the update already. A full list always says it now (`34ac983a`).
- **After the third round, repaired too.** When others painted more than 40 strokes on a layer while somebody was away, that person's stroke was painted once
  more, over everything (`9f0bb00d`). A decline could still get lost on a connection that was gone without anybody noticing, and one that was kept could
  decline the next call: every ring now has an id, and a decline is only for the ring it names (`49552b04`). The app and the server now both see to it that the
  files of a board come from the board's own server (`9f0bb00d`).
- **After the fourth round, repaired too.** The server now accepts only its own way to write the address of a board's file, and a picture without
  a proper address no longer keeps a board from being drawn (`9f0bb00d`). A stroke that was taken back and done again without a connection was lost when much was
  painted after it (`9f0bb00d`). When somebody declined a group call and another person signed in on the same page, it did not ring for them; and in a group, Answer and then
  Decline on a dead connection rang again (`83f9127f`).
- **Known, and left as it is.** When three people paint within the same seconds over a very slow connection and one of them loses it before the stroke is saved, two strokes at the
  same place can change their order. None is lost, and everybody sees the same. A decline that got lost rings again when the page is loaded anew within 45 seconds.
- **Not a fault, but a step after the update:** a bot that writes a news feed in a forum can be refused right after it, until the owner sets a switch.
  It is in [the update steps](../plans/2026-12-24-update-rehearsal.md#what-to-do-in-order).
- **Still open:** there is no screen yet for the record of who marked which room as a human space or an AI space. The server keeps the last 500 changes, and
  the owner and admins can read them only over the API ([how](../architecture/POLICY_SYSTEM.md#human-spaces-and-ai-spaces)).
- **The documents** still described the behaviour from before. They are corrected.

## For the owner to decide

1. **Two AIs that answer each other (AI-3).** In rooms already marked as AI space this begins with the update, within limits. Each answer uses somebody's paid AI. To avoid it, switch it off in Server Center › AI right after the update.
2. **Bots in private chats (AI-5).** They can write notes, boards and files again once somebody in the chat switches that on. Should chats that have a bot already begin with the switch on?
3. **Files of a reported private message (B).** When both people delete the chat, its files go although the report is still open. The words stay in the report. Should the files wait for the report?
4. **Going back after the update (WDB-1).** After an album picture was added and the server crashed, the older version may not start. What to do then is in [the runbook](../deployment/BACKUP_AND_RECOVERY.md#version-compatibility); the sure way back is the backup from before the update, without everything written since.
5. **The check of a backup (WDB-2).** `verify-inactive` can call a good backup bad when somebody once failed to show a presentation in a channel. It is rare, and no data is lost by it. Should the check be made more lenient?

## Not tried

A real iPhone, the real desktop app, and real calls between two networks. Also not: Safari and Firefox, Docker, a real push message, a real LiveKit
server, a real AI model. The nine readers did not read everything: replication and standby, payments, games and most of the desktop
app's voice code were left out.
