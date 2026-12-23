# Design polish branch: hand-over (2026-12-23)

`design/polish-2026-12`: the new look for the web app, the desktop app and the terminal client, and panels
that lift out and open in their own windows. It is based on `claude/bold-pasteur-gfch5s` at `4b5948ccb` and
meant to go into it. The small branch `fix/desktop-questions-and-whiteboard` is already merged there.

This branch is not merged or deployed. Both need the owner's explicit go-ahead.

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

## Browser checks

All 56 were run together at `83ecc5437`, the last commit that changes the app; 53 passed. After that run `sign-out` and
`signed-file-links` were tightened as told below; they pass, `sign-out` three times at once beside the other.

Three checks were changed for this branch. Please look at them:

- `sign-out`: its first step asked the server once, right after the sign-in page showed, and failed twice when
  other checks ran beside it. The page does not wait for the server (`handleLogout` is the same code in both
  branches), so the step waits for the server's answer to the sign-out and then asks once, as before. The
  pop-out steps are new.
- `signed-file-links` finds the picture viewer by its role and its button, not by class names this design does not
  have, and asks that the viewer and a pop-out window show the picture through its link.
- `staff-notices` uses this design's class name for the storage page's heading.

Three fail in the test machine's browser, as they did before: `dm-friends-end-to-end` (no service worker),
`pointer-effects` (nothing is drawn) and `build-identity` (needs a version stamp).

Unit tests, the type check and the terminal client's 71 tests pass. The server's own tests were not run here: outside
`core/crates/wabi-tui`, `core/` is the same as in the base.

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
- `authRefresh.ts`, `windowLink.ts`, `lib.rs` and the capability files were not touched for this.
- Pop-outs need no native command beyond the two that `own_page.rs` allows. Read from the code, not run: the 3D
  viewer and the layout fall back by themselves, and Tasks uses the native planner only on `/personal`.

Changed tests: about forty test and check files that existed before were edited, most of them because
markup, class names or wording moved. Please look at them for weakened checks:

    git diff --stat claude/bold-pasteur-gfch5s...design/polish-2026-12 -- '*.test.ts' frontend/scripts frontend/test scripts

Largest: `settingsFrameSource`, `settingsFrame`, `designLint`, `callShell`, `callSurfaces`,
`desktopViewport`, `stageBarCss`, and the browser checks `pointer-effects`, `gallery-workspace` and
`ai-guardrails`. In the other branch's own areas: `serverRulesOverview`, `projectAssistantTargets`,
`moderationCase`, `adminRankAffordances`, `keptContent.render`, `translatedInPlace.render`.
`ai-guardrails` and `project-worker-recovery` looked for native `<option>` elements; they open the app's
menus now, including the one that proves another person is not offered your bot.

## Not tested

A call through a real LiveKit server, the desktop update check, and, in the packaged desktop app, the
whiteboard picture fix and the pop-out windows.

## Next ideas

- Sections inside a server (Main, a project, Business), with a clickable mockup made for the owner. A
  role for a whole section needs server work and a security review; roles are set room by room today.
- Staying in calls across servers. Switching reloads the page (`savedServerActions.ts`,
  `enterCommunityApp`), which ends the call. Proposal: one frame per open server. Test storage first:
  frames from one address share `localStorage`, so `wabi.serverUrl` and every key without a server in
  its name collide. The Allow page must keep refusing to be framed.
