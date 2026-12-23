# Design polish branch: hand-over (2026-12-23)

Two branches, both based on `claude/bold-pasteur-gfch5s` at `9ff4e9c1f` and meant to go into it:

- `design/polish-2026-12`: the new look for the web app, the desktop app and the terminal client,
  panels that lift out and open in their own windows, and everything in the second branch.
- `fix/desktop-questions-and-whiteboard`: only the fixes that need not wait for the new look.

Neither is merged or deployed. Both of those need the owner's explicit go-ahead.

## What changed

- No server file changed on either branch.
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
- Desktop questions wait for an answer. Before, a ban or a delete could go ahead without one.
- The note, document and code editors keep their layout in the desktop app.

## Browser checks

RESULTS

## Needs a second AI's review

Sign-in lending, design branch only: `frontend/src/lib/detachedSession.ts`, `api/authRefresh.ts`
(`borrowSessionFrom`), `windowing/windowLink.ts`, `detachedPanels.ts`,
`src-tauri/capabilities/default.json` and `detached.json`.

Changed tests and checks to look at with care, because they are not this branch's own:

- Unit tests: `serverRulesOverview`, `projectAssistantTargets`, `moderationCase`, `adminRankAffordances`,
  `keptContent.render`, `translatedInPlace.render`. Each follows changed markup or a moved helper.
- Browser checks: `ai-guardrails` and `project-worker-recovery` looked for native `<option>` elements;
  they open the app's menus now, including the one that proves another person is not offered your bot.
  `member-timeouts` has one new class name, `gallery-workspace` the shared picture viewer.
- `designLint.test.ts` lost its list of exceptions, because none are left.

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
