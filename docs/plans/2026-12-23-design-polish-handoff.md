# Design polish branch: hand-over (2026-12-23)

Branch `design/polish-2026-12`, base `228308ef4`. Local only: not pushed, merged or deployed.
Pushing, merging and deploying each need the owner's explicit go-ahead.

## State

- Web app, desktop app and terminal client restyled; panels lift out and open in their own windows.
- No server file changed. Final checks on `d6a8b2a7a`: all frontend unit tests, 66 terminal client
  tests and 18 browser checks pass. Four other browser checks fail, on the old code too.
- Not tested: a call through a real LiveKit server, the desktop update check, the whiteboard picture
  fix in the desktop app.

## Trial merge with `claude/bold-pasteur-gfch5s` at `1e37c7d00`

16 files conflict (read-only `git merge-tree`; nothing merged): `AdminCenterStage`, `ChannelSidebar`,
`GroupSettingsPanel`, `WhiteboardTab`, `lore/LoreRolesAdmin`, `en/es/th.json`, and in `admin/`
`CommunityEntryPointsPanel`, `InfrastructureCenter`, `ModerationCenter`, `NetworkHealthPanel`,
`PrivacyCenter`, `SafetyRulesPanel`, `TailcatPanel`, `VolunteerBoostersPanel`.
Largest: `TailcatPanel` (7 places), `ModerationCenter` and `LoreRolesAdmin` (4 each).
Merge that branch into this one, keep its behaviour and wording, and put its new screens on the kit.

## Fixes that need not wait for the new look

- Apply alone, 0 type errors, own tests pass: `73b9aaec3` (board settings saved), `3a06bb44f`
  (All servers and desktop menus), `8fa66c593` (recorder and camera released; restyles its dialogs).
- Need a port: `9d0d07673` (desktop questions wait for an answer), `d6a8b2a7a` (board pictures; needs
  `73b9aaec3` first), `b15014fad` (call stage; language files only), `708b8838e` (desktop editors).

## Needs a second AI's review

Sign-in lending: `frontend/src/lib/detachedSession.ts`, `api/authRefresh.ts` (`borrowSessionFrom`),
`windowing/windowLink.ts`, `detachedPanels.ts`, `src-tauri/capabilities/default.json` and
`detached.json`.

## Next idea: stay in calls across servers

Switching servers reloads the page (`savedServerActions.ts`, `enterCommunityApp`), which ends the
call. Proposal: one frame per open server. Start after the merge. Test storage first: frames from one
address share `localStorage`, and `sessionStorage` within a tab, so `wabi.serverUrl` and every key
without a server in its name collide. The Allow page must keep refusing to be framed.
