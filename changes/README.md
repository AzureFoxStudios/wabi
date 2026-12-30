# Change notes

One small file for each change that people can notice. They become:

- **What's new** in Settings › About, on every server, also offline
- the post in the Wabi Updates room and the text of a GitHub release (`node scripts/changes.mjs print`)
- **What's new** in any Lore room whose project has a `changes/` folder

## Write one

Put it in `changes/next/`, in the same branch as the change. Name the file after the change, so that two branches never share one: `crt-slider.md`.

```markdown
---
kind: fixed
area: Appearance
pr: 464
picture: crt.webp
picture-text: The chat behind curved glass
---
The old monitor (CRT) works again. Its slider had done nothing since September.

## Hosts
Only what whoever runs a server has to do or know: before updating, before going back, new settings.
```

| Line | |
|---|---|
| `kind` | `new`, `better` or `fixed` |
| `area` | Where in Wabi, in one or two words |
| `pr` | Optional: `464` or `464, 473` |
| `picture`, `picture-text` | When people can see the change: a webp, png or jpg in the same folder, 400 KB at most, and what it shows. [One command takes it](#its-picture) |
| `headline` | Optional, for up to four notes of an update: a few words, 40 characters at most. The note goes on top, large and with its picture. The text goes on from the headline and does not say it again |
| `## Hosts` | Optional. Owners and admins see it in the app, and it is in the GitHub text. The room does not get it |

**The words.** Say what somebody can do now, or what stopped being broken. Name the thing. One to three short sentences, no file names, no "improved" without what. Limits and privacy facts have to be true. A change only hosts notice has nothing above `## Hosts`.

**Nothing to tell?** Then a commit message says why, on a line of its own: `Nothing to tell: only moves code`. GitHub asks for one of the two when a pull request changes the app.

**Nothing to see?** `No picture: it looks the same, only the wait is shorter`, also in a commit message. GitHub asks for a picture or this line when a change with a note touches a `.svelte` or `.css` file of the app. One picture is enough for several notes.

## Its picture

A change people can see brings a picture. One command takes it, in the real app, with made-up people and what they made up:

```bash
node scripts/changes.mjs picture crt-slider
```

1. The first time it writes `crt-slider.mjs` beside the note. Say in there how to get to what changed, and give back the part that changed, not the whole app. These are the steps for the picture of `2026-12-30/project-calendar`:

   ```js
   export default async ({ page, open }) => {
   	await open.project('Calendar');
   	return page.locator('.pcal');
   };
   ```

2. Run it again and look at `crt-slider.webp`.
3. Put the two lines it prints into the note, and commit the note, the steps and the picture. With the steps anybody takes the same picture again later, after a redesign for example.

**The way there.** `open.room('general')`, `open.project('Board')`, `open.chat('Nora Ellis')`, `open.workspace('Files')`, `open.settings('Appearance', 'Theme')`, `open.admin('Roles')` (the Server Center, needs `as: 'mira'`), `open.profile('sofia')`, `open.home()`, `open.rooms()`. A wrong name gets the right ones as an answer. From there on it is Playwright. Nothing has to wait: the picture is taken when nothing loads or moves.

**The part.** One element, or the first and the last of several: `[rows.first(), rows.last()]`. Some of the page stays around it, and more around a small or a flat part. The edges move so that they cut through no words. If something is in the picture that doesn't belong, give back a taller or a narrower part.

**Don't know the page yet?** After every run, also one that got stuck, `frontend/test-results/pictures/` has the whole window with a frame around the picture (`crt-slider-window.jpg`) and all words and buttons on it (`crt-slider-window.txt`).

| | |
|---|---|
| `--phone`, `--theme aero` | Tries it on a phone or in another theme and leaves the picture of the note alone |
| `--before` | Puts the same place in the older version beside it, for a change that is easier to get that way |
| `export const look = { phone: true, before: '4c13ca81c' }` | The same for good, in the steps. There are also `theme`, `as: 'mira'` (she runs the server), `width` and `height` of the window (1280 × 800) and `margin` around the part (20) |

It needs a browser (`npx playwright install chromium` in `frontend/`) and a server. The server comes from GitHub, which builds one for every pull request, with its changes in the Rust code: sign in with `gh auth login` once. Not on Linux x64, or on one older than Ubuntu 24.04? Build one (`mkdir -p frontend/build && cargo build -p wabi-server`) and name it: `WABI_SMOKE_SERVER_BINARY=target/debug/wabi-server`.

## Every screen on one page

```bash
node scripts/changes.mjs tour
```

walks through the whole app, on a computer and on a phone, and puts every main screen on one page: `frontend/test-results/tour.html`. Open it in a browser and point at a button: it says its name and its size. Press it, write what is wrong with it, and **Copy my list** gives you everything as text. The pictures also lie beside the page as files, in `frontend/test-results/tour/`.

It takes about 15 minutes. `tour settings "a card"` takes only the screens with one of these in their name, `--theme aero` another theme. Where a way is blocked, the page shows where, and the walk goes on. Don't post the page: the people on it are made up, but the Infrastructure screen shows the real network addresses of your computer.

A new screen gets its stop in `frontend/scripts/pictures/walk.mjs`. Only a page of Settings or of the Server Center and a panel beside the stage get theirs by themselves.

## Going live

Before the release build:

```bash
node scripts/changes.mjs live 2026-12-28 --title "Six new themes"     # changes/next/ becomes changes/2026-12-28/
git add -A changes && git commit
```

A second update on one day is `2026-12-28-2`. `release.json` in the folder holds the commit the notes stop at, and the title. The title is optional; without one the post is called "What's new" and the date.

Pick the headlines now, when it is clear what stands out, and give each a picture. A picture for the whole update is `cover.webp` (or png, jpg) in the folder.

## Telling people

On the testing server, once `/api/public/build-info` names the new commit:

| What went live | What people get |
|---|---|
| Only small fixes, no headline | Nothing in the room. What's new has them |
| At least one headline | One post in Wabi Updates that evening, without asking first, for everything that went live that day. Something really big: at once |
| A numbered version (0.9 and later) | The big page: an opening picture, one section per part of Wabi, every change people can see with its own picture, the part for hosts, the downloads. The same text on GitHub. The post in the room is the short form and leads there |
| Something broke and people felt it | Two or three honest lines: what, since when, whether anything was lost, that it is fixed |
| A planned restart | Only the "going down" notice (`scripts/going-down.sh`) |

`node scripts/changes.mjs print --for room` prints the post and names its pictures. An announcement channel shows it as a card, and **Read it all** opens the rest in the Reader: at most four headlines and about 2,000 characters, the rest is behind that button. Attach the pictures in the printed order and under the printed names: the card puts a picture at the line it is named after. Read the channel before and after. It keeps its posts forever.

Notes start on 27 December 2026. Older changes are in the Git history.
