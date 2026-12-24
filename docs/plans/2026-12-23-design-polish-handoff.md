# Design polish branch: hand-over (2026-12-23)

`design/polish-2026-12`: the new look for the web app, the desktop app and the terminal client, and panels
that lift out and open in their own windows. `claude/bold-pasteur-gfch5s` is merged in up to
`b8c451880`, and this branch is meant to go into it. The small branch
`fix/desktop-questions-and-whiteboard` is already merged there.

It was merged into `claude/bold-pasteur-gfch5s` at `cd967a2` on 23 December 2026, after the owner's "Add the new look".
It is not in `main` and not deployed; both need the owner's explicit go-ahead.

## What is new since `df6b4e540`

- `claude/bold-pasteur-gfch5s` is merged up to `b8c451880` (`176d3a1d3`: albums, relay passwords, the desktop tunnel
  door). Nine files clashed.
- `hooks.client.ts`: a pop-out window asks for the tunnel's key first and borrows its session after that. The modules
  loaded before that open no connection.
- `pop_out.rs`: a file dropped on a pop-out goes to the page, as in the main window. `outsideLinks.test.ts` asks for it.
- The album pin is gone from this design too. The owner's reason for a no, the note about a paused AI and the hint
  about a closed tunnel are drawn in it.
- `tunnelDoor.guard.test.ts`: the effect a person picks from a file is loaded in `importEffect.ts` here, and the entry
  for the pop-out page is gone, because that page sends the window nowhere. It reads HTML comments too.
- `album-browser-smoke`: looks for this design's menu, picker and notice. It also waits until the page has read
  the album again before it adds an item behind its back. Without that it failed now and then: with the read slowed
  by 20 to 90 ms, 2 of 6 runs failed before and none after.

Known and left as it is:

- Section tabs are not in this branch. They exist only in a mockup.
- Over private access no pop-out window is offered: the tunnel's address is known to one window only
  (`canOpenDetachedPanel`). Panels still float and dock. The tunnel check's pop-out is the test build's own window,
  not one from `open_panel_window`.
- Later on 23 December both were looked at and changed: the note about one paused AI and the hint about a closed
  tunnel in Lore's connect window ([the last cards](2026-12-23-last-cards.md)).
- A save button inside a pop-out works since then: the main window opens the save window for it. What a pop-out
  may ask of the app (`own_page.rs`) is unchanged.

## What is new since `22fef5de6`

- The desktop app opens pop-out windows by a command of its own (`8b0f49801`, next section). Two of the six
  sign-in files changed with it: `panelWindows.ts` (opening and focusing a window) and `windowLink.ts` (how it
  names the window it listens for). What they send, and to whom, is the same.
- `claude/bold-pasteur-gfch5s` is merged from `466b6a61f` to `3ebafafd7` (`63726273f`). Eleven files clashed. Lore keeps
  both sides: a guest is offered only what the server allows, and an unsaved edit is asked about. My AI sits under
  the community's name in Settings, between Emojis and Admin, because Storage belongs to this device here.
- Settings › My AI is drawn in this design (`123d212fd`). The member's own AI comes first and the four facts about
  cost and privacy after it; before there is an AI, the facts come first. "Check again" stands beside its answer, which
  used to appear out of sight at the top. No word and no request changed.
- It is merged again up to `c6011e7ad` (`9cd8d2500`: lost clicks, album removal). Three files clashed. `MainLayout.svelte`
  loses the listeners nothing ever sent to and keeps this branch's rule that Server home makes way when a workspace
  is asked for. `componentEvents.test.ts` finds no lost listener in this branch's own components.
- Changed tests: `settingsFrame.test.ts` passes "desktop app" and "can have an AI" by name instead of as a bare
  `true`, and `guestLoreAccess.test.ts` looks for this design's button.

## How the desktop app opens a pop-out window

The page asks for one with a command of its own, `open_panel_window` (`src-tauri/src/pop_out.rs`), and has no
right to make windows itself. The second reviewer chose this over giving the page that right, as an earlier
version of this branch did (`core:webview:allow-create-webview-window`).

- Only the window `main` on Wabi's own page may call it. A pop-out may exchange events and close itself
  (`detached.json`, unchanged).
- The page names the panel, the server, a title, and wide or narrow. The app writes the address, always its own
  `/detached` with both texts encoded, and the window's name, `detached-` and a random number, which it returns.
  Each text has a longest length, and a title loses its control characters.
- `nativeCommands.test.ts` says "no window is made from the page" again, a little more strictly, and that no
  capability file holds a permission to create anything. `pop_out_addresses.json` is read by the Rust test, which
  checks what is written, and by `detachedPanels.test.ts`, which checks what the page reads from it.
- `desktop-panel-windows-smoke` asks for windows directly from the page and for one from a pop-out, and is refused.
  The app of `22fef5de6` fails that step: its page could.

If the owner wants no desktop pop-outs at all, `canOpenDetachedPanel` says no on the desktop; panels still float
and dock there.

## What changed

- Nothing under `core/` changed except the terminal client, `core/crates/wabi-tui`.
- The other branch's new screens (rules overview, call helpers, private access, AI guardrails, first-time
  set-up) are drawn in this branch's style. Their markup hooks, words and behaviour are kept.
- The server rail shows names, gives each server a colour and marks the current one. A folder's list
  was cut off at the rail's edge; it opens as the app's menu now.
- On a phone, long buttons wrap and shrink, so Infrastructure fits a 320px screen. Narrowing a window
  no longer plays the Channels drawer closing across the page.

## The urgent fixes

- Board settings, the canvas colour and formulas are saved; pasted and dropped pictures reach the board.
- All servers and the desktop menus answer a real click.
- The recorder and the camera let go of the microphone and camera.
- An open menu closes on the first Escape.
- Desktop questions wait for an answer. Before, a ban or a delete could go ahead without one.
- The note, document and code editors keep their layout in the desktop app.

## Results

The full run was made at `176d3a1d3`. After it came changes to two checks and small spacing fixes in My AI and the
album card (`0636ff7a8`); the unit tests, the type check and the three browser checks that show those screens were run again
there.

| What | Result |
|---|---|
| Unit tests | 4,647 pass (bun 1.4.4, as in CI) |
| Type check | 0 errors, 65 warnings |
| Python guards in `scripts/tests` | 723 run, none fail; 160 of them skipped, all because PowerShell is not installed here |
| Browser checks | all 63 pass: 61 together (`album-browser-smoke` after its repair), with a server stamped with its commit, and `dm-friends-end-to-end` and `pointer-effects` in a full browser with a screen |
| Terminal client | 75 tests pass |
| Desktop app, its Rust tests | 115 pass, 200 times in a row |
| Desktop app, `desktop-panel-windows-smoke` (new) | passes |
| Desktop app, `desktop-dead-ends-smoke` | 43 steps pass; the system's save window (4 steps) does not |
| Desktop app, `desktop-tunnel-door-smoke` | the first 48 steps pass; stops at the save window, so the steps after it did not run: a dead tunnel, "every request had a key", "no log has the key" |
| Desktop app, `desktop-own-pages-smoke` | all but a mouse click in a second window (1 step) |
| Desktop app, `desktop-shell-native-smoke` | menu, server list, rail and Settings pass; stops at "Maximize window" |

The desktop checks ran on a debug build, on a screen that shows one window at a time and always full size. The app
of the base itself, built and run the same way, stops at the same steps: `desktop-dead-ends-smoke` and
`desktop-tunnel-door-smoke` were compared at `b8c451880`, the other two at `466b6a61f`. Please run these once
on a normal screen. The steps of `desktop-shell-native-smoke` behind "Maximize window" were only read: the window
buttons are 44 by 35 pixels and named as it expects. The server's own tests were not run here: outside
`core/crates/wabi-tui`, `core/` is the same as in the base.

An earlier version of this page said that `dm-friends`, `pointer-effects` and `build-identity` cannot pass on the test
machine. That was wrong: they need the set-up above, and `dm-friends` also looked for the old badge's names.

Checks of the other branch that were changed. Please look at them:

- `sign-out`: its first step asked the server once, right after the sign-in page showed, and failed twice when
  other checks ran beside it. The page does not wait for the server (`handleLogout` is the same code in both
  branches), so the step waits for the server's answer to the sign-out and then asks once, as before. The
  pop-out steps are new.
- `signed-file-links` finds the picture viewer by its role and its button, not by class names this design does not
  have, and asks that the viewer and a pop-out window show the picture through its link.
- `staff-notices`, `member-ai-browser-smoke`, `desktop-dead-ends-smoke` and `dm-friends-end-to-end` look for this
  design's names.
- `nativeCommands.test.ts`: the window rule, see "How the desktop app opens a pop-out window".
- `volunteer-boosters-field` covers the access code in its pictures again and stops when it cannot find it. It
  needs a second machine and was not run.

## The pop-out windows, after their security review

The review of `e5cbc1fbf` found the shape sound and asked for these. Please read them again:

- A window keeps the account it started with (`detachedSession.ts`). It compares `sub` in every token it is
  lent, from the token it was opened with, and stops as signed out when it differs or is missing. The other
  token is never stored. Tests: `detachedAccount.test.ts`.
- A window for another server says so, also without a line to the main window. The refresh token a pop-up
  is born with is thrown away before it stops.
- A channel's name comes from the channel list, never from the address (`detachedPanels.ts`).
- A sign-out in another window ends a pop-out of the same sign-in, and no other. It shows why it stopped
  in place of the chat. `sign-out-browser-smoke` proves it for a remembered and for a lent sign-in, and with a
  main window that changed accounts.
- `lib.rs`, `own_page.rs` and the capability files were not touched for this. The window command came later.
- Pop-outs need no native command beyond the two that `own_page.rs` allows. Read from the code, not run: the 3D
  viewer and the layout fall back by themselves, and Tasks uses the native planner only on `/personal`.

After the second review (`8d5f72386`, `ea31f4551`), which changed `detachedSession.ts`, `authRefresh.ts`,
`authKeepAlive.ts`, `windowLink.ts`, `panelWindows.ts` and `hooks.client.ts`. Please read these six again:

- A window that has stopped says goodbye once, is off the list and is given nothing more, so its panel opens again.
- A pop-out drops the copies of refresh tokens it was born with, except a remembered one of its own server, and
  renews for no other server. `/detached` opened in the app's own tab touches no stored sign-in.
- The main window lists a pop-out, and follows its links, only when server and account are its own.
- No menu offers a window on the desktop while the server's address is known to one window only.

Changed tests: about forty test and check files that existed before were edited, most of them because
markup, class names or wording moved. Please look at them for weakened checks:

    git diff --stat claude/bold-pasteur-gfch5s...design/polish-2026-12 -- '*.test.ts' frontend/scripts frontend/test scripts

Largest: `settingsFrameSource`, `settingsFrame`, `designLint`, `callShell`, `callSurfaces`,
`desktopViewport`, `stageBarCss`, and the browser checks `pointer-effects`, `gallery-workspace` and
`ai-guardrails`. In the other branch's own areas: `serverRulesOverview`, `projectAssistantTargets`,
`moderationCase`, `adminRankAffordances`, `keptContent.render`, `translatedInPlace.render`.
`ai-guardrails` and `project-worker-recovery` looked for native `<option>` elements; they open the app's
menus now, including the one that proves another person is not offered your bot.

## The second review, point by point

| Point | What | Commit |
|---|---|---|
| 1 | Drafts survive float, dock and send | `d0b0e1ef8`, `a4e17ebd0` |
| 2, 5, 6, 7 | Pop-out windows and their sign-in | `8d5f72386` |
| 3 | The friends check and its badge | `6a817f268` |
| 4, 17 | Terminal client: paging, who can read, a late answer, a crash | `27c5326ec` |
| 8 | No window offered that would not work | `ea31f4551` |
| 9, 10 | Float places belong to the account; an unsaved code edit is asked about | `d4ded9474` |
| 11 | Pictures in the journal | `0bad8b83d` |
| 12 | Every label has words, in three languages | `ea96793c1`, `1922f8f01` |
| 13, 15 | Controls after Cancel; desktop settings before they are known | `a5e9aa24b` |
| 14 | Somebody without media in a call: nothing to see today, see below | `ea96793c1` |
| 16 | The access code in the field trial's pictures | `989226cdd` |

What these do not cover:

- **10:** a panel closed by the app itself, for example by going to another page, does not ask. The other side panels
  (admin, media, reader, profile, tasks, calls) were searched for typed text they would lose; none was found.
- **13:** the project picker in `LoreRepositoryWorkspace` is repaired, but nothing in the app opens it today.
- **14:** the word shows whenever a person's tile has no media, and it is never wrong: everyone drawn in a call comes
  from a list that always has their stream. For the same reason nothing in the app reaches it today, and the old
  tile's "Disconnected" was out of reach too. People who are in the room but not connected get no tile
  (`rosterParticipants` in `CallModal.svelte` is worked out and never used). Showing them is a decision of its own.

## Not tested

A call through a real LiveKit server, the desktop update check, the packaged (release) desktop app, and the
whiteboard picture fix in the desktop app. When the system's password store asks a question that nobody answers,
the desktop app waits at "Checking your session"; that is older than this branch and was not changed.

## Next ideas

- Sections inside a server (Main, a project, Business), with a clickable mockup made for the owner. A
  role for a whole section needs server work and a security review; roles are set room by room today.
- Staying in calls across servers. Switching reloads the page (`savedServerActions.ts`,
  `enterCommunityApp`), which ends the call. Proposal: one frame per open server. Test storage first:
  frames from one address share `localStorage`, so `wabi.serverUrl` and every key without a server in
  its name collide. The Allow page must keep refusing to be framed.
