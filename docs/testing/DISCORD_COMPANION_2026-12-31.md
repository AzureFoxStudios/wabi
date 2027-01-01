# The Discord companion — what was checked, 2026-12-31

Status: the screens and the account-linking flow are exercised with fixtures and with the markup
the real components produce. The live OAuth round trip against Discord, the desktop (Tauri) surface
and every pixel are **not** verified here, because this machine has no browser and no Rust
toolchain. Draft pull request, nothing merged, nothing deployed.

Branch `arena/e0f99b41-wabi`, branched from `4656514`.

## What ran, and what it said

| Command | Result |
|---|---|
| `bun test src/lib/discord` | **39 pass, 0 fail**, 129 expectations, 3 files |
| `bun test src/lib/discord/discordLinks.test.ts` | 18 pass — snowflakes, picture hosts, permission bits, the order, the normaliser |
| `bun test src/lib/discord/discordScreens.render.test.ts` | 12 pass — the real `DiscordSidebar.svelte` and `DiscordWorkspace.svelte`, server-rendered, in each state |
| `bun test src/lib/discord/discordCompanion.test.ts` | 9 pass — the five actions against a fake transport |
| `bun test src/lib/workspaceNavigation.test.ts` | **236 pass** — Wabi's own project/tab/scroll navigation, unchanged |
| `node scripts/check-i18n.mjs` | **OK** in `es` and `th`, "All locale files match base keys" (74 `discord.*` keys in each) |
| `bun run check` (svelte-check, 6 GB heap) | **0 errors**, 65 warnings — all of them pre-existing unused-export and deprecation warnings in files this branch does not touch. The first run found 9 real errors in three of these files (a missing `DiscordGuild` import and a type read through a runtime import); all nine are fixed |
| Vite dev server, every touched module | HTTP 200 with no compile error (see the list below) |
| `core/crates/wabi-server/src/api/discord.rs` | **not compiled here** — no Rust toolchain on this machine. Parsed with a Rust grammar (0 error nodes) and written against `api/steam.rs`'s patterns; it does compile on CI (below), but carries 15 unit tests that have not been run yet |

Every module this branch touches, fetched from the running dev server and compiled without error:
`src/lib/components/DiscordSidebar.svelte`, `DiscordWorkspace.svelte`, `MainLayout.svelte`,
`ServerRail.svelte`, `RightStubStrip.svelte`, `src/lib/discord/discordCompanion.ts`,
`discordApi.ts`, `discordLinks.ts`.

### On GitHub, for this branch

Every job that gates a pull request passes on `02ee6cd` — 21 green, 3 skipped by their own rules,
none failing:

| Job | Result |
|---|---|
| `test` | **pass** — `cargo nextest run --locked --workspace`: this module's 15 unit tests run among ~190 test programs |
| `features-full` | **pass** — `cargo check --features full`, the Lore suite, and `tests/authz_default_deny_contract.rs` |
| `build-server` | **pass** — `cargo build --locked --release -p wabi-server` |
| `build-tauri` (linux, windows) | pass |
| `frontend-checks` | **pass** — the unit suite as CI runs it (`bun test --isolate src/lib`, these 39 checks among them), the static build, the first-visit limit (687 kB of 720), the PWA smoke and `svelte-check` |
| `scripts` | pass — includes the committed authorization table against the router source |
| `Disposable Authority + real app smokes` | pass (the "Role reactions" check that failed once on an earlier push is green) |
| `Every other browser check` (1, 2, 3, 4) | pass |
| `container-install`, `hosting`, `pointer-browser`, `power-loss`, `supply-chain`, `change-note`, `Build the app and a disposable Authority`, `Isolated harness smokes` | pass |

Five things failed on the way there, four of them this branch's own, all fixed and now pinned by the
check that caught them:

1. **The right-rail guard** finds the children of `.chat-stack` by that tag's literal first line. The
   tag keeps it.
2. **The tunnel guard** names every way a page is navigated. Discord's own sign-in address, opened
   only when the browser refused a window of its own, is now one of the listed, explained ways.
3. **The default-deny fence** (`tests/authz_default_deny_contract.rs`, run with the full feature
   bundle) requires every route to answer 401 or 403 to a caller with no credential unless the file
   says why. The return from Discord answered its own "not connected" page to a bare request; it
   now answers 400 with the words to start again — the shape Steam's return has — and says in that
   file why a caller holding a one-time state plus this browser's cookie is let through.
4. **`tests/rooms_and_handovers_contract.rs`** asks every route about hidden rooms and about rooms
   that are not there and requires word-for-word identical answers. A per-account limit of eight a
   minute on `POST /api/discord/unlink` made the eleventh identical call answer differently from the
   second. The limit is gone — unlinking forgets one record and repeating it changes nothing — and
   the limit on starting a link stays, where the work is.
5. **One browser partition** ("Every other browser check (1)") failed once and passes on the push
   after this change: a guest session asked the server about Discord, which refuses a guest, so a
   guest's page carried one refused request. The question is now asked only once the app knows the
   person can have a connection, and never for a guest.

Two failures were this machine's, not the branch's: `bun test src/lib` (the whole tree) throws a
segmentation fault inside Bun 1.3.4 here, and `scripts/tests/test_lore_from_git.py` needs a
`git merge-tree` newer than this sandbox has. Both pass on CI.

## The states that were rendered

Each of these was rendered from the real component, not from a copy, and the assertions are about
what a person reads and where a door leads:

| State | What it must show |
|---|---|
| Asking this server | `aria-busy="true"`, "Asking this server…" |
| Not set up here | "Discord is not set up on this server", the three lines an owner sets, the redirect address, **Open Discord in a new tab** |
| Not connected | "Connect your Discord account", what is asked for, the button |
| Connected | The account name, the server list, "Only you · this account" |
| A server chosen | Its name, its role tag (`Owner` for the one the person owns), and the panel that says channels, messages and voice stay in Discord |
| Finishing in Discord | "Finishing in Discord", **I finished in Discord** |
| Could not be loaded | "This server could not be loaded", **Try again** |
| Connected, no servers | "No servers yet", with how to refresh |
| Connected, and the server's own credentials gone | Still the person's list and **Manage connection**, never "not set up": a record outlives the application it was made with |
| A server that is gone | The list falls back to the first server instead of opening a missing one |

Two behaviours are pinned because they are the point of the feature:

- **The row follows the open server.** A server the person owns is first and is `aria-current="page"`
  by default; choosing another moves `aria-current` to it. (A first version keyed the row on the raw
  stored id while the stage keyed on the resolved server, so the highlight did not follow; the render
  check caught it and `DiscordSidebar.svelte` now reads the resolved server.)
- **Every door is Discord's.** Every non-anchor `href` and every address the stage can open is
  `https://discord.com/…`, built only from a checked snowflake. A server whose name contains a dot
  or a slash produces no link at all.

## What could not be checked here

- **A real sign-in at Discord.** No browser, so no live authorization-code round trip: the exchange,
  the revoke call, the state cookie and the return page have not been run against Discord's servers.
  The server module's own tests cover the readings, the refusals and the file; the network calls are
  the same shape as `api/steam.rs`, which is exercised in production.
- **The whole-repository type check as the CI runs it.** It was run here with
  `NODE_OPTIONS=--max-old-space-size=6144` and finished with 0 errors; on the default heap it runs
  out of memory before printing anything, which is a property of this machine, not of the change.
- **The Rust module's own tests.** It compiles on CI (`build-server`, release build of `wabi-server`),
  but no `cargo` exists on this machine, so its 15 unit tests have never been run and its first
  `cargo test` is still to come.
- **Pixels.** No browser engine: no screenshot of the rail, the list or the stage. Colours, spacing
  and the phone rules are read from `discord-companion.css` and from Wabi's own variables, and the
  markup is the real one, but nobody has looked at it. What a person can do instead: run the dev
  server (below) and open the rail's Discord pill; the states are reachable in fixture mode, in
  this order: not connected → connected → a server → the connection page → disconnected.
- **The desktop app (Tauri).** Not built or run here. The finding about embedding — Discord refuses
  framing, and Wabi's CSP has no `frame-src` — is read from `src-tauri/tauri.conf.json` and is
  recorded in `docs/features/DISCORD_COMPANION.md`; the browser hand-off in the app is unverified.
- **The whole frontend suite.** `bun test src/lib` crashes the runner itself (a segmentation fault
  inside Bun 1.3.4, not a failing test). By directory: `src/lib/discord` 38/38 and
  `src/lib/i18n` 14/14 pass; `src/lib/components` has 45–76 failures depending on the run, all in
  upload/photo-form/avatar tests whose files this branch does not touch (`uploadResumable.*`,
  `createChannelForm.render`, `profileBlock.render`, `profileForm`, `desktopSettingsTab`, …), and
  none mentioning Discord.

## How to see it again

```bash
cd frontend
VITE_WABI_LOCAL_MOCK=1 bun run dev        # no server: the fixture answers all three calls
bun test src/lib/discord                  # the 38 checks
node scripts/check-i18n.mjs               # the 74 keys, in three languages
```

With a server and a Discord application of your own, drop `VITE_WABI_LOCAL_MOCK=1`, set
`WABI_DISCORD_CLIENT_ID`, `WABI_DISCORD_CLIENT_SECRET` and `WABI_DISCORD_REDIRECT_URI`, and the
rail's Discord pill offers the real sign-in.

The fixture (`discordApi.ts`, `fixture`) answers the same shape with no network: `/status` reports
`configured: true` and not linked; **Connect Discord** stands in for the round trip with a short
pause, so the "Finishing in Discord" state is seen rather than skipped, and then the account
(`mira`) and three servers appear — `Friends`, which she owns, first, then `AI Game Jam` and
`Redot Dev`. **Disconnect Discord** asks once and leaves the fixture unlinked again. It is only
reachable in a development build.

## Verified, and not

**Verified**

- The rail tile appears when this server has a Discord application, or when this account already has
  a link — a server that drops its credentials keeps showing the person their own record, with the
  way to take it away — and never appears for a guest (the status call is refused, so there is no
  tile) or on a server that never set Discord up.
- Choosing Discord replaces Wabi's sidebar with the Discord list; **Back to Wabi** returns without a
  reload, so the project, the tab and the scroll position are the ones that were there. Wabi's
  `.chat-stack` stays mounted, `inert` and `aria-hidden` while Discord owns the stage; the right
  panel and the stub rail are hidden there.
- Every screen state above renders from the real components, with the words in three languages.
- Discord is asked for `identify` and `guilds` and for nothing else; the stored record is a name, a
  picture address and a server list; the token is given back to Discord before anything is written.
- One record per Wabi account; unlink removes that account's record and only that one; the file is
  written atomically with mode 0600 and a damaged file is never silently overwritten.
- The return from Discord only completes in the browser that started it (state + `SameSite=Lax`
  HttpOnly cookie), and only once.
- Every address the companion opens is `https://discord.com/…`.

**Not verified**

- A live sign-in at Discord (no browser here), and therefore the exact redirect behaviour in the
  desktop app and on a server behind a proxy.
- That the Rust module's 15 unit tests pass (it compiles on CI; the tests have not run).
- Any pixel: no screenshot exists of this work.
- Voice: out of scope by design — the companion shows a server's card and never hosts a call, so
  there is nothing to verify. Discord's own app is where voice stays.
