# The first visit: fewer files, and all at once

Date: 23 December 2026. On the audit branch's work, not in `main`, not live. Built by an AI agent; a second one looked for ways to break it.

## In plain words

Opening Wabi for the first time was slow, mostly because the browser learned about its files bit by bit and fetched hundreds of small ones. On a middling phone line the sign-in page can now be used after about 1.2 seconds instead of 2.7, and a message can be written about 2.5 seconds after opening instead of 7.3. Later visits are not slower, and behind HTTPS on a slow line they are several times faster.

A bug came to light on the way and is repaired: **without a connection the web app did not start on a real server.**

## The numbers

| Line | Screen | Visit | Time before | Time after | Files | kB |
|---|---|---|---|---|---|---|
| Direct, slow | sign-in page | first | 2.72 s (2.69–2.74) | **1.23 s** (1.20–1.27) | 138 → 21 | 763 → 424 |
| Direct, slow | sign-in page | second | 0.28 s (0.26–0.31) | **0.22 s** (0.21–0.24) | 1 → 2 | 13 → 21 |
| Direct, slow | message field | first | 7.26 s (7.20–7.30) | **2.55 s** (2.53–2.58) | 326 → 44 | 1498 → 1036 |
| Direct, slow | message field | second | 0.64 s (0.62–0.72) | **0.59 s** (0.53–0.63) | 20 → 22 | 29 → 30 |
| Direct, fast | sign-in page | first | 0.49 s (0.47–0.51) | **0.28 s** (0.23–0.32) | 139 → 21 | 765 → 424 |
| Direct, fast | sign-in page | second | 0.19 s (0.19–0.28) | **0.16 s** (0.14–0.17) | 3 → 4 | 21 → 29 |
| Direct, fast | message field | first | 1.27 s (1.26–1.34) | **0.56 s** (0.54–0.59) | 326 → 50 | 1498 → 1096 |
| Direct, fast | message field | second | 0.40 s (0.38–0.44) | **0.34 s** (0.33–0.38) | 16 → 23 | 27 → 34 |
| HTTPS, slow | sign-in page | first | 1.97 s (1.96–1.98) | **1.20 s** (1.18–1.25) | 137 → 18 | 696 → 394 |
| HTTPS, slow | sign-in page | second | 1.48 s (1.47–1.50) | **0.29 s** (0.27–0.30) | 3 → 1 | 15 → 7 |
| HTTPS, slow | message field | first | 6.04 s (5.92–6.16) | **2.92 s** (2.88–2.98) | 328 → 62 | 1356 → 1111 |
| HTTPS, slow | message field | second | 4.87 s (4.80–4.91) | **0.81 s** (0.73–0.85) | 23 → 29 | 17 → 41 |
| HTTPS, fast | sign-in page | first | 0.40 s (0.38–0.45) | **0.31 s** (0.25–0.37) | 138 → 21 | 703 → 420 |
| HTTPS, fast | sign-in page | second | 0.37 s (0.34–0.51) | **0.20 s** (0.18–0.29) | 3 → 3 | 15 → 15 |
| HTTPS, fast | message field | first | 1.02 s (1.00–1.05) | **0.60 s** (0.53–0.66) | 328 → 56 | 1356 → 1110 |
| HTTPS, fast | message field | second | 1.10 s (1.05–1.23) | **0.45 s** (0.42–0.59) | 21 → 25 | 17 → 41 |

Middle value of the rounds, with the shortest and longest. Five rounds for the sign-in page; three or four for the message field, because the made-up sign-in ran out after fifteen minutes in both versions (the script signs in anew for each round now). Files and kB are what came over the line until then. The first screen of a second visit asks for a few more kilobytes than before in some rows; that is one picture or a few answers more or less that made it in time.

On the direct slow line the old version lost what was typed once on every second visit. The new one never did.

"Direct" is HTTP/1.1 straight to the server. "HTTPS" is what a reverse proxy does: HTTP/2, a real host name and the service worker (the part that keeps an offline copy). On `127.0.0.1` the app switches that part off, so a measurement there cannot see it.

"Slow" is 4 megabits a second down, 1 up, 80 ms there and back. "Fast" is 100 down, 40 up, 10 ms.

## How it was measured

`scripts/first-visit/measure.mjs`, with a release build of each version, by turns, on one machine (4 cores) with nothing else running:

```bash
node scripts/first-visit/measure.mjs --program before=OLD_SERVER --program after=NEW_SERVER --rounds 5
```

The other work of the audit branch was merged after the measurement. With it the sign-in page needs 353 kB by the check below.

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

## An invitation on one bar of signal, 30 December

Most people meet Wabi at an invitation, on a phone. In a home network that is plain http, and the line can be bad. Measured on a line like one bar of signal (100 kbit/s down, 50 up, 600 ms there and back, 1 packet in 100 lost), one run each, from opening the link:

| What the friend sees | Before | Now |
|---|---|---|
| anything at all | 22 s | 3 to 5 s: whose place it is, and that it is loading |
| the form | 71 s | 55 s |
| can write in the room | 162 s, after a sign-in form that nobody had asked for | 156 s |
| longest time without any change on the screen | 44 s | 33 s |

The whole takes as long as the app is heavy: 543 kB until the form, about 1 MB more until one can write. That is as it was. Changed is what somebody sees meanwhile, and that nothing they typed gets lost.

| Cause | What was done |
|---|---|
| the start screen waited for two large stylesheets it does not use | they come beside it and are switched on when they are here (`data-wabi-look`); the app waits for them |
| an invitation got no list of its files and asked for them step by step | the build writes one for `/join`, beside the one of the sign-in page |
| over plain http a browser opens six connections to a server, and six large files took them all: what somebody pressed waited behind them | four files at a time |
| the app's start stood in the page before the script that takes the start screen away. If the end of the page came late, nobody heard the app say "ready", and **the start screen stayed for good**. On `/` as well, for everybody who had the files already | the app comes last in the page |
| a stylesheet of the invitation page lost on the way led to an error page, without the invitation | it is asked for until it is here |
| a script lost on the way cannot be asked for again without a reload (see below) | the page fetches it and starts over by itself (since 2 January 2027; before, it only offered "Try again"); the link stays |
| after joining, the app opened at once and showed its sign-in form until its files had come | the invitation page stays, with a line that shows how much has arrived |

The app's frame was covered by this before. Since 1 January 2027 the sheets that only the sign-in page has are asked for in the same way too. Not changed: anywhere else in Wabi a lost stylesheet of a page still leads to the error page.

## An invitation without the app around it, 1 January 2027

The invitation waited for 543 kB, and most of that was not its own: every page shared one layout, and that one holds the whole frame of the app. Now every other page is in `src/routes/(app)/` (the addresses stay as they are), and `/join` has a layout of its own with only the sheets it uses.

| | before | now |
|---|---|---|
| What an invitation loads, after a build, packed with brotli, without the page itself | 543 kB | 125 kB in 14 files |
| One bar of signal, a phone, plain http: the form is there | 54 s | 25 s |
| …the account is made | 68 s | 37 s |
| …the app's message field is there | 153 s | 158 s |

Times from one run each on a made line (100 kbit/s down, 50 up, 600 ms there and back, one packet in a hundred lost), with the name typed in no time. The last row is the same within what two runs differ by: the app behind it weighs what it did.

- `src/routes/+layout.svelte` must not come back: what stands there is loaded by an invitation too. `src/lib/routesInApp.test.ts` fails for a page beside `(app)`, because it would open without styles and words.
- The words: `LIGHT_SECTIONS` in `src/lib/i18n/door/sections.ts` is what an invitation says. Everything else comes with the layout of the app.
- The stylesheets: `index.html` names none any more. The script in `src/app.html` asks for those of the page that is opened, in the order the app needs (`styles` in `scripts/first-visit-build.ts`).
- What only the desktop app, the Android app or the showcase needs is loaded there (`src/hooks.client.ts`).
- Gone from `/join`, on purpose: the sign for a lost connection and the line before an update (both belong to the live connection, which this page does not have), and the scenery behind some looks. The worker for the offline copy is no longer set up there either: it would fetch the whole app in the background, on the same weak line. It is set up when the app opens.
- Going from the app to an invitation and back loads the app anew, because the sheets of both on one page would mix.
- The form was compared with the one before in all 22 looks, before anything is typed, style by style for every element: only the scenery is gone. `check-first-visit.mjs` fails when an invitation uses a value that only a sheet of the app sets.

What still weighs the most: the Svelte and SvelteKit runtime, the reader for plural forms in texts, the colours of the themes and the icons.

## The small room, 1 January 2027

Whoever joins on a weak signal had to wait for the whole app before the first word. Now they are in the room right away: its last thirty messages and a field to write in (`src/lib/firstRoom`). The app loads behind it and takes over.

- It is a part of the invitation page and not a second Wabi: signing in, the choice of the room, the addresses and the words are the same ones. It reads and sends over plain requests; the live connection, files, reactions and everything else come with the app.
- **The takeover is not a reload.** The app starts behind the small room, and the small one goes when the app shows the same room with the same messages, nothing is on its way and nobody has touched a key for a second and a half. Half a sentence goes along into the field of the app, the cursor too.
- **Nothing twice, nothing lost.** Every message has a name (`client_message_id`) that stays the same, and the server knows it when it comes twice (`message_repeats.rs`). It says so beside the messages of a room (`knows_repeats`), as `init` does on the live connection, and only then is one sent again by itself. That is needed in any case: Chrome itself repeats a request when a connection it used before breaks off, and the page never hears of it (counted: sent once, three times on the line within 7 ms).
- **Until the server has answered, a message stands in the app's own outbox** (`src/lib/firstRoom/outbox.ts`, `src/lib/wabidb`). Whoever closes the page in the middle finds it in the app, which goes on with it. What a server that does not say that word did not answer is left to the app too: it finds out whether it arrived, and says so.
- **What somebody waits for goes first.** While they type, one file of the app comes at a time; from "Join" until the room can be read, none does, and a large one on its way begins again later; after that, two at a time.
- If a script of the app is lost for good, only a new start brings it, and that would forget what stands in the field. So the page asks to send it or clear it first.
- A Welcome page with something to say, rules to agree to and a room that hides everything behind a tap come first, as before, in the app. So does a room that keeps nothing: nobody could ask it whether a message arrived.
- Below the field stands who can read along and how long it is kept, in the words of the app (`privacyState.ts`). What is still missing there until the app comes: the note that AIs may read along.
- An encrypted message is named as one and never sent in a readable way. The room an invitation leads to is an open one.
- Words the server did not take stay in the small room with the reason until somebody touches them, also when the app is ready. The reasons are the server's own and in English, as in the app.
- On a good line the app is there as soon as the account is: then it opens, and nobody sees the small room.
- Known: a message that is deleted or changed meanwhile stands there as it was until the app comes.
- What is read or only typed is not written to the device. A room that keeps nothing never opens here, so nothing said there is written down.
- The desktop and the Android app have all files with them and go straight to the app.

One bar of signal on a phone, plain http, three runs on the made line of above. The app used to be the first place to write in, after 153 s.

| | name typed in no time | with 15 s of typing (two runs) |
|---|---|---|
| The form is there | 24 s | 24 and 25 s |
| The account is made | 37 s | 51 and 49 s |
| **They can write** | 54 s | 63 and 64 s |
| The app takes over | 157 s | 160 and 164 s |

What would come next, for the time until the form: the fields for name and password in `index.html` itself, and letters and mark after the scripts instead of beside them.

## What guards it

- `frontend/scripts/check-first-visit.mjs`, after a build and in `frontend-checks.yml`: fails when the sign-in page needs more than 20 files or 430 kB (14 and 384 on 1 January 2027), and has limits for the app, an invitation and pages of their own. The app's limit went from 720 to 620 kB with its words on 2 January 2027. It fails when a text is in no part, when the app says one that only comes later, and when an `import()` of a screen does not wait for its words. It also fails when the sign-in page uses a text that is not in the part of the language file it comes with. And when the app brings KaTeX or yjs along at the start: until 1 January 2027 it did, 98 of its 695 kB, for formulas and shared documents most people never open. And when the sign-in page brings along what carries a call.
- `frontend/scripts/first-visit-browser-smoke.mjs`, with the other browser checks: the real build from the real server at desktop and phone width, in three languages: signing in, a later visit, no connection, lost files, and a page still open after an update. It also holds the second part of the words back, and loses it, while it opens the message menu, the search and the settings.
- `frontend/scripts/invitation-weak-signal-browser-smoke.mjs`, with the other browser checks: an invitation whose files come slowly, one whose stylesheets each get lost three times or are gone from the server, and one with a lost script.
- `frontend/scripts/first-room-browser-smoke.mjs`, with the other browser checks: the small room while no file of the app is there, an answer that gets lost, words the server does not take, a takeover while somebody types, one on a line that breaks, and one with a lost script. It also takes the picture of the change note.
- A server test for the compressed files and their headers.

## What the second agent proved, and what was done

- One lost stylesheet opened the app without its styles, until a reload. Files of the app are asked for again twice now, styles included.
- One lost language file left text keys on `/privacy`, `/terms` and other pages opened directly. Asked for again now.
- A script lost once stayed lost in Chrome 151, however often it was asked for again: the browser remembers a failed import, and
  also a failed preload, until the page is reloaded. Chrome 158 forgets a failed import. So `src/app.html` gets the app's files with plain
  requests, which leave no such mark, and `+page.svelte` imports them only when all are there. Measured again on a slow line: the
  same time and the same amount, and no file comes twice. Screens that are opened later still ask for a reload when their file is lost.
- With session storage blocked, no rooms appeared. An older fault that only showed with the new order; repaired.

It confirmed that an open page goes on when the server is replaced, old to new and new to old. Notes, opened for the first time in a page of the old version, says that it could not be loaded, as before.

The styles of every element were compared between both versions on 19 screens at two widths: no difference.

## A lost file of the start itself (2 January 2027)

The files of the app are asked for again until they are here, those of the start were not. Each of the 14 was cut off once: with 10 of them Wabi did not open. Either nothing ran and the start screen stayed, or the error page came, and only in two cases did the button on that page help. It was found without a bad line: a made-up phone that loaded Wabi again and again as fast as it could lost such a file three times in some 1,300 rounds. What broke it off there is not known.

- The start screen in `src/app.html` now asks for all files of the start until they are on the device. Then it loads the page again, and that one finds them there.
- Before the app's code runs, the sign of it is the import that failed. After that SvelteKit reports the loss to `handleError` in `src/hooks.client.ts`, which keeps it from showing its error page.
- Three times at most, because a mistake in a file looks the same as a lost one. Then the page says that a part of it got lost, and "Try again" loads it. The count is kept in the session storage; where a browser blocks that, the page does not load itself again, it only says so.
- An invitation, the opening page and the start right after joining do the same, with their own words: the invitation is in the address, and nothing is typed yet. Screens that are opened later are as they were.
- `first-visit-browser-smoke.mjs` loses one file of each kind, and lets one stay away.

## The words of a screen come with the screen (2 January 2027)

After signing in the app loaded 714 kB, and 170 of them were texts: every text of every screen, in a language file of its own. The app itself says about a quarter of them. So the build cuts each language in two.

| | before | now |
|---|---|---|
| What the app loads after the sign-in page, packed with brotli | 714 kB | 574 kB |
| …of that, English texts | 170.6 kB | 29.4 kB |
| One bar of signal: from "Sign in" to the message field | 98.1 and 95.6 s | 76.8 and 80.9 s |
| …from opening the address to the message field | 151.0 and 142.9 s | 127.1 and 134.6 s |
| …settings, pressed the moment the message field is there | open after 24 s | open after 37 s |

Two runs each on the line described above (100 kbit/s down, 50 up, 600 ms there and back, one packet in a hundred lost), a computer's width, with name and password typed in no time. The last row is the price: whoever goes straight to another screen waits for its words, then. Counted from opening the address it is the same as before (174.7 and 166.5 s, now 164.7 and 171.9 s), and a quarter of a minute later the words are there.

- `appMessages()` in `scripts/first-visit-build.ts` reads which texts the finished files of the app name (`scripts/text-keys.mjs`). Those are `src/lib/i18n/app/<language>.ts`, all others `src/lib/i18n/later/<language>.ts`. Nobody keeps a list: a new text in the app lands in the first part by itself.
- Every `import()` of a file that says a text of the second part waits for that part too. So a screen opens with its words or not yet, never with the names of texts. That is 96 of 404 such imports; the others wait for nothing.
- Nothing that opens in the first seconds needs the second part, on a wide screen and on a phone. It is fetched five seconds after the app has connected, so that the messages come first; a screen that is opened sooner asks for it at once. The offline copy takes it right after the files of the app.
- Whoever waits for such a screen longer than 0.4 seconds sees a thin line run along the top edge until it is here. Before, most dialogs gave no sign, and the one for the settings stood below the screen.
- When the second part of another language gets lost, English stands in for it, as it does for a whole language, and the next screen asks again.
- When English gets lost too, the same notice comes as for any other lost file. It is asked for again for some minutes, sooner when the connection is back, and the screen that waits for it then opens by itself.
- The Admin area takes the place of everything else, so while it is on its way there is a button that leads back.
- Changing the language fetches both parts of the new one. When they do not arrive, the language on the screen stays.
- The texts for the sign-in page, for an invitation and for the opening page are in neither part: they come with those pages (`src/lib/i18n/door/sections.ts`).
- A text whose name is put together from a variable alone (`$_(name)`) is found where the names stand written out. A name that comes from the server cannot be found: write such names out in the file that shows them.

## Chosen without asking

- **No message field before the rooms have arrived,** and none on a server without rooms. What was typed there was lost.
- **The offline copy leaves out the older font formats** (woff, ttf). Every browser that can keep the copy reads the newer one.
- **Build files are no longer given to other websites** (no CORS headers). Nothing used that.
- The server program grows by about 4 MB for the compressed files.
- The desktop app is not grouped; it reads from its own disk. Its build was made and its pages opened in a browser.

## Not tried, not done

- A real phone, Firefox, Safari, the packaged desktop app, a real proxy (nginx, Caddy, a tunnel).
- Guest sign-in, a custom brand in the browser, sheets, documents and the whiteboard with real files, each page of Admin.
- The sign-in page still carries the code for the live connection. Taking it out means changing how the first page, the layout and the sign-in form share it. What carries a call left it on 1 January 2027: 39 of its 423 kB, which come with the app now. On the line like one bar of signal from above, in the middle of three runs each, the form is there after 52.6 s instead of 57.8 s. Somebody who signs in at once can write after 140.9 s instead of 139 s, no more than two such runs differ anyway: nothing won and nothing lost for them.
- When a file never arrives and never fails, the person stays on the sign-in page without a word. Not compared with the old version.
- With all browser storage blocked, Wabi does not start. The same before.
