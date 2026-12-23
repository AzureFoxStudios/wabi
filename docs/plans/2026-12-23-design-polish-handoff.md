# Design polish branch: hand-over (2026-12-23)

Two branches, both based on `claude/bold-pasteur-gfch5s` at `63680c67d` and meant to go into it:

- `design/polish-2026-12`: the new look for the web app, the desktop app and the terminal client,
  panels that lift out and open in their own windows, and everything in the second branch.
- `fix/desktop-questions-and-whiteboard`: only the fixes that need not wait for the new look.

Neither is merged or deployed. Both of those need the owner's explicit go-ahead.

## What changed

- Nothing under `core/` changed except the terminal client, `core/crates/wabi-tui` (design branch).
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

One full run per branch, in a windowless browser, against a server built from that branch. After it, only
the other branch's two test-only commits were taken in.

- Design branch: 47 of 51 passed. Urgent fixes: 44 of 48 passed. The same four failed on both.
- `dm-friends-end-to-end`: that browser has no service worker. It fails on the older base too.
- `pointer-effects`: nothing is drawn in that browser. It fails the same way on the older base.
- `build-identity`: needs a server with a version stamp, which a plain build does not have.
- `private-access-and-call-helpers`: the Admin page was gone in the middle of the check. It passes when run
  alone on both branches and it passed on the other branch's machine. The reason was not found.

Also: 4,245 frontend unit tests on the design branch, 68 terminal client tests, type check without
errors on both branches, all three languages complete. Two or three audio timing tests can fail while the
machine is busy; they pass alone.

`workspace` found a real fault that was there before: the tooltip of a tab behind an open menu took the
Escape key, so the menu needed a second press. Fixed on both branches, with a test.

## Needs a second AI's review

Sign-in lending, design branch only: `frontend/src/lib/detachedSession.ts`, `api/authRefresh.ts`
(`borrowSessionFrom`), `windowing/windowLink.ts`, `detachedPanels.ts`,
`src-tauri/capabilities/default.json` and `detached.json`.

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

A call through a real LiveKit server, the desktop update check, and the whiteboard picture fix in the
packaged desktop app.

## Next ideas

- Sections inside a server (Main, a project, Business), with a clickable mockup made for the owner. A
  role for a whole section needs server work and a security review; roles are set room by room today.
- Staying in calls across servers. Switching reloads the page (`savedServerActions.ts`,
  `enterCommunityApp`), which ends the call. Proposal: one frame per open server. Test storage first:
  frames from one address share `localStorage`, so `wabi.serverUrl` and every key without a server in
  its name collide. The Allow page must keep refusing to be framed.
