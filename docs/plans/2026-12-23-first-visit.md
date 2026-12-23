# The first visit: fewer files, and all at once

Date: 23 December 2026. On the audit branch's work, not in `main`, not live. Built by an AI agent; a second one looked for ways to break it.

## In plain words

Opening Wabi for the first time was slow, mostly because the browser learned about its files bit by bit and fetched hundreds of small ones. On a middling phone line the sign-in page can now be used after about 1.2 seconds instead of 2.8, and a message can be written about 2.6 seconds after opening instead of 7.4. Later visits are not slower, and behind HTTPS on a slow line they are several times faster.

A bug came to light on the way and is repaired: **without a connection the web app did not start on a real server.**

## The numbers

*The final measurement is still running; the table goes here. The times above come from single rounds on the way.*

"Direct" is HTTP/1.1 straight to the server. "HTTPS" is what a reverse proxy does: HTTP/2, a real host name and the service worker (the part that keeps an offline copy). On `127.0.0.1` the app switches that part off, so a measurement there cannot see it.

"Slow" is 4 megabits a second down, 1 up, 80 ms there and back. "Fast" is 100 down, 40 up, 10 ms.

## How it was measured

`scripts/first-visit/measure.mjs`, with a release build of each version, by turns, on one machine (4 cores) with nothing else running:

```bash
node scripts/first-visit/measure.mjs --program before=OLD_SERVER --program after=NEW_SERVER --rounds 5
```

- The time runs from opening the address until one can click in the field and type. The page itself notes it, in every drawn frame.
- **Only text that stays counts.** While the rooms had not arrived, the old version showed a field that lost what was typed. The script types again then, and counts from there.
- The made-up member has finished the welcome page. A new member lands on that page first; the message field that `scripts/update-rehearsal/first-visit.mjs` times is only a flash before it. That script and this one agree within 0.2 seconds all the same.
- Before is `8f1f43e`, after is `f1c1ba2`. Both use `xlsx` 0.18.5 from npm in place of the pinned package, because its address could not be reached. It is not among the files counted here.

## Where the time went

Found with `--trace`, which prints when each file was asked for and when it was there.

| Cause | Cost on the slow line | What was done |
|---|---|---|
| 21 code-colouring grammars, one after another, before the app was even asked for | about 1.9 s after signing in | one file, fetched beside the app |
| nearly every shared piece of code was a file of its own: 145 files before sign-in; HTTP/1.1 fetches six at a time | most of the rest | grouped: 14 files for the sign-in page |
| the browser learned of files step by step (page, then start, then sign-in page, then app) | one round trip each | the page names them all in its first lines; for somebody signed in, the app's too |
| all of the English text on the sign-in page | about 0.3 s | only the parts used there; the rest comes with the app |
| files compressed anew for every request, quickly and not well | a sixth more to load | compressed once, when built |
| the offline copy was never found again | every file asked for on each later visit | see below |
| the offline copy started at once and took the line from the page | hidden on `127.0.0.1` | it starts when the page is quiet, and takes over what is loaded already |

So it was not only the number of files. The chain of grammars alone was a quarter of the wait for the message field.

When somebody starts to type on the sign-in page, the app behind it starts to load. A visitor who only looks does not load it that way.

## The start without a connection

The server answers with `Vary: Origin`: "this answer depends on who asks". Browsers send `Origin` for scripts and not for the copies the service worker makes, so the worker found none of its own copies. Shown with a real server: 90 files failed and the page stayed empty. The check in the repository passed, because its small test server did not send that header. It sends it now.

Repaired in both places: the worker ignores the header for build files, and the server no longer sends it for them. Build files are public and the same for everybody. Answers of the API and uploads keep their headers; a test holds that.

## What guards it

- `frontend/scripts/check-first-visit.mjs`, after a build and in `ci.yml`: fails when the sign-in page needs more than 20 files or 430 kB (now 14 and 344), and has limits for the app and for pages of their own. It also fails when the sign-in page uses a text that is not in the part of the language file it comes with.
- `frontend/scripts/first-visit-browser-smoke.mjs`, with the other browser checks: the real build from the real server at desktop and phone width, in three languages: signing in, a later visit, no connection, lost files, and a page still open after an update.
- A server test for the compressed files and their headers.

## What the second agent proved, and what was done

- One lost stylesheet opened the app without its styles, until a reload. Files of the app are asked for again twice now, styles included.
- One lost language file left text keys on `/privacy`, `/terms` and other pages opened directly. Asked for again now.
- With session storage blocked, no rooms appeared. An older fault that only showed with the new order; repaired.

It confirmed that an open page goes on when the server is replaced, old to new and new to old. Notes, opened for the first time in a page of the old version, says that it could not be loaded, as before.

The styles of every element were compared between both versions on 19 screens at two widths: no difference.

## Chosen without asking

- **No message field before the rooms have arrived,** and none on a server without rooms. What was typed there was lost.
- **The offline copy leaves out the older font formats** (woff, ttf). Every browser that can keep the copy reads the newer one.
- **Build files are no longer given to other websites** (no CORS headers). Nothing used that.
- The server program grows by about 4 MB for the compressed files.
- The desktop app is not grouped; it reads from its own disk. Its build was made and its pages opened in a browser.

## Not tried, not done

- A real phone, Firefox, Safari, the packaged desktop app, a real proxy (nginx, Caddy, a tunnel).
- Guest sign-in, a custom brand in the browser, sheets, documents and the whiteboard with real files, each page of Admin.
- The sign-in page still carries the code for the live connection and calls, roughly 100 kB. Taking it out means changing how the first page, the layout and the sign-in form share it.
- When a file never arrives and never fails, the person stays on the sign-in page without a word. Not compared with the old version.
- With all browser storage blocked, Wabi does not start. The same before.
