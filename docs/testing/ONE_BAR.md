# One bar of signal

Wabi should work on one bar of phone signal: open it, read, write, get an answer. Pictures, the offline copy and maps can wait their turn. This page is about the line that shows whether it does.

You need Linux with `ip` and Python 3, no root. The check at the end also needs Node, the packages of `frontend/`, Playwright's full Chromium (`bunx playwright install chromium`, in `frontend/`) and a server program with the page built in. Ubuntu 24.04 and GitHub's machines forbid private networks without root until you allow them: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.

## Try your own change

```bash
scripts/one-bar/one-bar 3001          # your server on port 3001; open the address it prints
scripts/one-bar/one-bar drop 15       # the signal is gone for 15 seconds
scripts/one-bar/one-bar meter --reset # what went over the line since the last time
```

Open a second browser at the server itself: that person has good signal.

| | One bar | Why this |
|---|---|---|
| Down, up | 100 and 50 kbit/s | Between Firefox's "GPRS" and WebPageTest's "Edge" |
| There and back | 600 ms, mostly 500 to 730 | The same two |
| Lost | 1 packet in 100 | Facebook's "Edge, lossy" |
| Queue | 5 seconds | A big download really stands in the way of a small message |
| Gone | 15 of every 120 seconds; from a script only when you say so | A tunnel, a lift |

About 12 kB arrive in a second. `--line far` is a fast line to the other side of the world (250 ms there and back, 1 in 100 lost). `--help` has the rest, `scripts/one-bar/one-bar check` measures the line itself.

It counts every packet of real TCP connections, so what the kernel sends twice costs twice. What it leaves out: radio that has to wake up first, and a signal that changes from second to second.

**Who stands in front of your server matters.** By itself the program speaks plain HTTP/1.1 and only pretends to greet with https. With `--front '<command>'` a real web server (Caddy, nginx) ends the line, as on a real address: then HTTP/2 puts every file on one connection, and what goes first is up to that web server.

**Not with Vite.** Its page is thousands of loose files. Build the page (`STATIC_BUILD=1 bun run build` in `frontend/`) and let the server hand it out, or put `ownPage()` of `one-bar.mjs` between.

## In a script

```js
import { oneBar } from '../../scripts/one-bar/one-bar.mjs';
const line = await oneBar(server.origin);
const browser = await chromium.launch(line.browser);
await page.goto(line.address);
await line.drop(15);
const { up, down } = await line.meter(true); // down.line: bytes since the last time
line.stop();
```

Playwright's 30 seconds are too short here, and its `waitForFunction` can hang on this line: ask with `page.evaluate` in a loop, as `check.mjs` does.

## The check

```bash
node scripts/one-bar/check.mjs --program target/release/wabi-server
```

One person comes for the first time, another has the app on the phone already, both on one bar. It takes about four minutes, more where the server or the machine is slow. GitHub does not run it. Run it when you change how the page starts, the offline copy, the live connection or how a message is sent.

On 30 December 2026, eight rounds (the row without any signal: one):

| | Now | Limit | Where it has to go |
|---|---|---|---|
| First visit, sign-in form there | 54 to 56 s | 65 s | 6 s |
| First visit, messages there | 141 to 147 s | 160 s | 10 s |
| First visit, down the line | 1,780 to 1,898 kB | 2,100 kB | 100 kB |
| Opened again, messages there | 13 to 16 s | 20 s | 2 s |
| Opened again, down the line | 82 to 90 kB | 110 kB | 20 kB |
| Opened without any signal, the room is there | 0.8 s | 5 s | 1 s |
| A message, until the other one has it | 0.3 to 0.5 s | 2 s | 1 s |
| Written while the signal is gone, there after it is back | 0.6 to 16 s | 25 s | 3 s |

The check speaks plain HTTP/1.1 to the server. With https and HTTP/2 a first visit is about 20 seconds quicker, because it packs better.

The limits lie a little above what it takes today. They keep it from getting worse; they do not say that it is good. When something gets faster, lower its limit in `check.mjs` in the same change.
