# The service worker

`frontend/static/sw.js`, no library. `+layout.svelte` registers it in the browser (not in the native apps, not on local preview addresses), once the page no longer needs the line. The only web app manifest is `static/manifest.webmanifest`.

## What it does

| Asked for | Answer |
|---|---|
| `/`, `/personal`, and the community's own address (`WABI_COMMUNITY_PATH`), which the copy itself names | The copy on the device. Two seconds later it asks the server whether there is a newer page |
| Any other page | The server first, the copy when there is no signal. Some pages need the headers the server sends with them (`/connect-ai`) |
| `/_app/immutable/*` | The copy, else the server; what somebody used is kept |
| `/uploads/*` | Always asks the server; the bytes come from the copy when the server says they are the same |
| `/api/*` | Not touched |

## A new version

The browser finds that `sw.js` changed and starts the new worker beside the old one. It

1. waits 8 s, since an update begins while somebody is opening Wabi;
2. takes unchanged files from the version before and fetches the rest, one at a time on a slow line, up to four at once on a quick one. While a page says on the channel `wabi-line` that it needs the line (`keepLineFree()`), nothing new is started: for a call to its end, for signing in or opening 20 seconds at most, because a page that never gets done may be the broken one;
3. fetches the page `/` last. It has to name this same version (`wabi-version`), so files and page always belong together;
4. takes over and tells the open pages its version. A page of another version offers to reload. Taking over waits until the old worker has nothing to do, so a page doesn't ask that one for news when somebody comes back while a new one is `waiting`.

A browser stops a worker's install after a while: Chrome after five minutes, Firefox after about one. What has arrived stays, and the page registers it again (`goOnAfterStop` in `src/lib/pwa/offlineCopy.ts`: after 15 s, and twice as long after each try that brought nothing, 10 minutes at most). Until everything is there, the version before stays in use, whole.

The 3D engine, the pictures of the looks and those of What's new are stored only when somebody opens them (`scripts/on-demand-assets.mjs`).

## When the copy is not used first

Nobody may be stuck on a version that doesn't work. The server is asked first, for ten seconds at most, when

- **this version did not start the last time.** Each start leaves a note, and the page takes it away once Wabi runs (`ItRuns.svelte`, behind the sign-in form and behind the app). Closing Wabi before that costs one question to the server and nothing else;
- **the server no longer works with it.** `app.html` has a number, `wabi-breaks-older`. **Raise it by one when the server changes so that pages already on people's devices stop working with it.** An old page then learns on its next start that it has to reload;
- **a screen is no longer to be had.** The server has a new version, that one isn't complete on the device yet, and somebody opens a screen this device never kept (a 404 for a build file);
- **something in front of the server wants a sign-in** (a redirect, 401, 403, or a page that isn't Wabi's). The open page says so, too;
- **the server was last seen handing out this version more than 14 days ago.**

Reloading with Shift goes past the worker.

## Checks

- `src/lib/pwa/startsFromCopy.test.ts`: the worker on a stand-in for a phone, with updates cut off, versions that do not start and servers that moved on
- `scripts/pwa-production-smoke.mjs`: the built app in a real browser, without a connection and through an update
