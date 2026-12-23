# The second walk through the whole app

Date: 24 December 2026. On the branch `claude/walkthrough-2`, joined with the newest audit branch; not in `main`, not live. Made by an AI agent with six helpers that only looked. Everything ran on one machine against empty servers with made-up people. No live server was contacted.

## In plain words

**The question:** "If I put this version live and use it on my computer and my phone, what will look wrong or not work?"

**The short answer:** it works. You can sign up, chat, call, share files, plan, draw and run the server on both sizes. The walk found roughly a hundred faults. Those marked "broken" (something could not be done, or work was lost) are all repaired here. What is left is small, or is a choice only you can make.

**The five that mattered most, all repaired:**

1. *You could lose your own admin pages.* After changing your name and reloading, the app no longer recognised you, and Admin disappeared. Your rights on the server were never gone; only the screen was wrong.
2. *Two people could wipe out each other's work*, on a project card and with Undo on the whiteboard.
3. *After an outage the app gave up for good.* If the server was away for a few minutes (a restart, a train tunnel), it stayed offline until you reloaded.
4. *On the phone, buttons lay under other things:* "Manage server", the last button of a new event, and the message box while in a voice room.
5. *The phone's Back button left Wabi* when a picture, a forum thread or Admin was open.

**What you will still notice after going live:**

- Unread marks disappear when the page is reloaded. This is a known limit, and in my view the most useful thing to build next.
- A guest loses the visit at every reload.
- In Spanish and Thai, some areas still speak English (Documents, Sheets, Present, the keyboard page, parts of Notes and Wiki).
- There is no button to hand the server to somebody else.

**One thing to check before going live:** the build must run `frontend/scripts/fetch-openmoji.sh`. The Docker build does. Without it the emoji picker shows broken pictures.

**What this walk cannot tell you:** the "phone" was a desktop browser made small and told to behave like a touch screen. A real iPhone or Android can still differ, above all with the keyboard open, in calls and with notifications. Ten minutes with your own phone are worth it.

## How it was tested

- Sizes: 1440×900, 1024×700 and 390×844 with touch.
- People: owner, admin, moderator, members, a guest, and people who were muted, timed out or banned.
- "Seen" in the test column means: watched failing in the browser, and not covered by a step of its own afterwards. "Walk check" is `frontend/scripts/second-walkthrough-browser-smoke.mjs`, one real browser check with a step for each fault named there.
- For the first commit (the mark, the end of an address) I also ran the new tests against the old code and saw them fail. For the others the fault was seen in the browser first; I did not run each new test against the old code.

## Findings

Severity: **broken** = cannot be done or work is lost; **annoying**; small. Every row was seen at least twice unless it says "once".

### Repaired

| What happened | Who, where | Severity | Test | Commit |
|---|---|---|---|---|
| After a change of name and a reload the app took you for somebody else: Admin gone for the owner, own profile empty, one person too many in the list | everybody, both | **broken** | `selfInRoster.test.ts` | 5f16af9 |
| Two people save the same project card: the second wiped the first one's change without a word | members, both | **broken** | `sharedCards` tests | 65568a2 |
| Whiteboard: Undo also removed what others had drawn since, for good | members, both | **broken** | `boardUndo` tests | 8ecfded |
| After about 10 tries the app stopped connecting until a reload; its sign for that was covered | everybody, both | **broken** | walk check | 7b97618 |
| Server home: tabs lay over "Manage server" | staff, phone | **broken** | walk check | 62237f2 |
| New event, edit event, new project: the buttons ended under the phone's bar | everybody, phone | **broken** | walk check | 67ec1eb |
| "Present to channel" failed with a server error for decks with many decimals (most imported ones) | members, both | **broken** | `workspace_cas` Rust test; the cause measured: 9 of 200 numbers changed when saved and read | 87ad8e1 |
| Presentation room: "End" and most keys off the right edge | presenter, phone | **broken** | seen | c34cdf9 |
| A new device or a guest landed on the dead text page of a voice room | everybody, both | **broken** | `channelTypes` test, walk check | 5f16af9 |
| Albums: a second album showed its pictures under the first one's name and buttons | members, both | **broken** | seen | e4bcb13 |
| Wiki: after somebody else's change every further Save failed, without the reason | members, both | **broken** | seen | 85fdac4 |
| Whiteboard: text could not be seen while typing on a dark theme | everybody, both | **broken** | seen | 8ecfded |
| "Discuss in chat" said the text was in the message box; it was not | members, both | **broken** | seen | 62237f2 |
| Word filters: a rule that was "on" did nothing, because the main switch was off and called "Rules paused" | owner, both | **broken** | seen | 5d4d8b6 |
| A message with more than four files hid the rest | everybody, both | **broken** | walk check | 62237f2 |
| `<words>` in a message vanished; tables fell apart | everybody, both | **broken** | walk check | 62237f2 |
| A message that was refused could not be sent again or removed | everybody, both | annoying | walk check | 62237f2 |
| In a voice room the message box was gone or covered, there was no Mute key, and joining opened an empty sheet | everybody, phone | annoying | walk check | 87fa89a |
| Back left Wabi while a picture, a thread or a new thread was open | everybody, phone | annoying | seen | 5d4d8b6 |
| Back left Wabi from Admin | staff, phone | annoying | walk check | 87fa89a |
| Pictures that load late pushed the newest message out of view | everybody, both | annoying | seen | 62237f2 |
| Forum, wiki and gallery did not show others' new entries until reopened | members, both | annoying | seen | 5d4d8b6 |
| A lifted room ban brought the room back only after a reload | members, both | annoying | `a_lifted_room_ban_is_heard_by_the_person` | 27c7e69 |
| A room closed to you: another one opened without a word | members, both | annoying | seen | 87fa89a |
| Staff mute looked like "mic on" to everybody else | members, both | annoying | seen | 5f16af9 |
| Friends and new groups said "Online" of everybody | everybody, both | annoying | seen | 69475ae |
| Admin overview counted devices as people | owner, both | annoying | seen | 69475ae |
| `/join` made a permanent handle with a space in it | newcomers, both | annoying | seen | edb90cb |
| More than 20 stickers: the rest were broken pictures | everybody, both | annoying | `rate_limit` Rust test | 87ad8e1 |
| Reader threw typed text away at one click, and opened a PDF as gibberish | everybody, both | annoying | seen | e14e0e2 |
| "Sheets" and "Present" as side panels only showed an error | everybody, desktop | annoying | seen | c34cdf9 |
| An ended presentation had no way back; arrow keys did nothing after the start | members, both | annoying | seen | c34cdf9 |
| Of several docked panels only one came back after a reload | everybody, desktop | annoying | walk check, `layoutSchema.test.ts` | 5371d03 |
| A guest could not open Notes | guests, both | annoying | `notes-scope-browser-smoke.mjs` | 5bdb0c8 |
| Guests who had left stayed in the others' lists | everybody, both | annoying | looked at again after the repair: gone | 87fa89a |
| Picture viewer: copying said nothing, a JPG was copied as a link, no download | everybody, both | annoying | looked at again after the repair: gone | f1d3414 |
| A link to a document was covered by Welcome | newcomers, both | annoying | seen | 87fa89a |
| `/personal`: the bar was wider than the screen | everybody, phone | annoying | looked at again after the repair: gone | 87fa89a |
| A wrong password while making an admin: the message was out of sight | owner, both | annoying | looked at again after the repair: gone | 87fa89a |
| A member's "Create project" did nothing; leaving a group, removing someone and archiving a card asked nothing | members, both | annoying | seen | 5d4d8b6, 65568a2 |
| Done and open tasks looked the same when read | everybody, both | annoying | seen | 5d4d8b6 |
| The Allow page for an AI had no styling | members, both | annoying | seen | 5d4d8b6 |
| The words for who can read a message were English only | everybody, both | annoying | walk check | bfe604d |
| The Wabi mark was black on dark; an address in a message took the full stop with it | everybody, both | small | unit tests, failing before | 9ab1f77 |
| Owner's lists said "saved" out of sight; two "general" without a kind; the password page did not mention recovery codes to the owner | owner, both | small | seen | a6d9494 |
| STL models without directions were pitch black; album as a list printed over itself on the phone; the translator was asked for although off | everybody | small | seen | e14e0e2, 87fa89a |
| About twenty more: focus in the edit box, reply colour in Daylight, Ctrl+B twice, order of suggestions, missing spaces, scroll position in Admin, search that stayed when changing rooms | everybody | small | seen | 5d4d8b6 |

### Not repaired

| What happens | Who, where | Severity |
|---|---|---|
| Adding someone without a device to an encrypted group stops all sending; the message does not say who it is | members, both | annoying |
| While the server is away an action can show the raw text "Failed to fetch", and an encrypted file "couldn't decrypt" | everybody, both | annoying |
| Signed out by the server (ban, recovery): the sign-in page gives no reason | members, both | annoying |
| A guest's My Planner and Documents do not open; the profile offers a password form | guests, both | annoying |
| Printing a sheet prints the whole app | members, desktop | annoying |
| Sheets: the right end of the toolbar is out of sight beside an open side panel | members, desktop | annoying |
| Forum list: neither the number of replies nor "Solved" for a marked reply | everybody, both | annoying |
| Search in a room only looks through loaded messages, and says "no match" | everybody, both | annoying |
| In room settings on a phone, Back closes the list behind the dialog | staff, phone | annoying |
| The end of a time-out is written in UTC in the chat, forum and gallery | timed-out members, both | annoying |
| Two moderators on one report: the slower one can reopen a case already closed | staff, both | annoying |
| A name, a picture or an AI's mark changed by others shows beside old messages only after a reload | everybody, both | small |
| Call buttons on an AI's private chat ring for ever | members, both | small |
| Admin › Channels: "Messages" always shows "—", and the table is cut on a phone | owner, both | small |
| Rules overview: links open the page, not the setting; "Runtime tuning" leads nowhere | owner, both | small |
| An event without a start time becomes 12:00 AM (once) | everybody, both | small |
| CAD review: the text box opens without the cursor in it | everybody, desktop | small |
| An imported `.xlsx` is exported as `.xlsx.xlsx`; cells after an error say "STALE" | members, desktop | small |
| Presenter's preview of the next slide is cut in a narrow window; the map's notice lies behind its keys (once) | members | small |
| Wiki: "replaced on just now", "Original version" after the first edit, a link to a missing page does nothing | members, both | small |
| English inside Spanish and Thai: about 480 texts in Documents, Sheets and Present, about 130 on the keyboard page, parts of Notes, Whiteboard, Wiki, Voice, Add-ons and People | everybody, both | small |
| A refused request (404) for the public list of communities at each start. Harmless | everybody, both | small |

## What needs your taste or decision

My advice comes with each. The first four are worth a decision before many people join.

1. **Unread marks live only in the open page.** *Advice: build it.* Store "read up to here" for each person and room on the server. It is a new stored record, so it needs its own careful step.
2. **A guest's visit ends at a reload or a break of 1.5 seconds**, and only five new guests an hour may come from one address, so a guest can be locked out. *Advice: keep the visit for ten minutes after the last contact.* There is already a switch for keeping absent guests; look at it first.
3. **New rooms keep messages for 24 hours.** Good for privacy, a surprise for people used to other chats. *Advice: leave it, but let the first set-up ask.*
4. **No screen to hand over the server**; only a direct request can. Another chat is working on the server side of this. *Advice: a screen after that work.*
5. **Welcome returns at each reload** until its last button is pressed. *Advice: count opening any room as done.*
6. **The starter room "announcements" is open to everybody**, though a read-only kind exists. *Advice: use that kind.*
7. **Two rooms are called "general"** (text and voice). *Advice: call the voice one "Lounge".*
8. **You carry ADMIN in chat and OWNER in People.** *Advice: OWNER in both.*
9. **Nobody is told about a new report, and a missed call leaves no trace.** *Advice: put both into Activity.*
10. **Invite-only is said only at the end of signing up.** *Advice: say it at the top of the form.*
11. **Not there at all:** blocking a person, a list of your sign-ins, deleting or exporting your own account, turning a guest into a member, renaming a group. *Advice: blocking and "sign out everywhere" first.*
12. **Presenting is invisible to the room**; people need the link. *Advice: post one line with the link.*
13. **Undeafen leaves you muted.** Some apps do this on purpose. *Advice: go back to how it was before.*
14. **STL, 3MF and STEP models lie on their side**, because those formats count upwards differently. *Advice: a "stand up" key in the viewer.*
15. **Whiteboard on a phone has no zoom.** *Advice: two fingers zoom and move, one draws.*
16. **"Files" is offered in every room**, but is a dead end without the optional Lore service. *Advice: hide it then.*
17. **The Map asks an outside host** (`tiles.openfreemap.org`) when opened. *Advice: say so before the first load.*
18. **Half-typed text is lost at a reload**, and the language does not follow the browser. *Advice: both are small and worth doing.*

## What I did not get to

- Real phones and tablets, the desktop app, and calls between two different networks.
- A group call with three people, dragging with a finger, and notifications (they need `https`).
- Spanish and Thai on most screens beyond Settings, signing in and the chat.
- DWG drawings (they need an extra program), a file link running out in earnest, `/personal` without a connection.
- The soundboard: the walk found no screen for it.
- The rows under "Not repaired": seen and described, not started.

## The checks at the end

After joining the newest `claude/bold-pasteur-gfch5s`:

- `bun run test`: 4660 passed, 0 failed. `bun run check`: 0 errors. The known failures about `xlsx` do not show here, because a copy of that library from npm stood in for the one that could not be fetched.
- Browser checks: 82 of 82 pass on the joined code. An earlier full run found two real misses of mine (a picture written as `<image>` was shown as text, and a close button had lost its name); both are repaired. Six existing checks were adjusted, because they waited for old words or did not answer a question that is new.
- Of the 18 checks that run elsewhere in CI, 16 pass, among them encryption by default, calls and the installable app. The two for Documents, Sheets and Present were not run; they need extra services.
- All Rust tests of the server: three failures, all on the known list for this kind of machine (no IPv6, running as root): `explicit_ipv6_loopback_is_preserved`, `failed_retention_write_preserves_policy_and_rolls_back_new_channel` and `allocated_cleanup_failure_closes_admission_and_restart_refuses_remnants`. The storage engine's own tests were not run; nothing in it was changed here.

## Pictures

Left before, right after; made-up people. In a voice room on a phone, the message box and the call's keys lay on top of each other:

![Phone, before and after: message box and voice keys](2026-12-24-second-walkthrough/voice-and-writing.webp)

Server home on a phone, with the tabs over the owner's buttons:

![Phone, before and after: Server home](2026-12-24-second-walkthrough/server-home.webp)
