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
| `picture`, `picture-text` | Optional: a webp, png or jpg in the same folder, 400 KB at most, and what it shows |
| `headline` | Optional, for up to four notes of an update: a few words, 40 characters at most. The note goes on top, large and with its picture. The text goes on from the headline and does not say it again |
| `## Hosts` | Optional. Owners and admins see it in the app, and it is in the GitHub text. The room does not get it |

**The words.** Say what somebody can do now, or what stopped being broken. Name the thing. One to three short sentences, no file names, no "improved" without what. Limits and privacy facts have to be true. A change only hosts notice has nothing above `## Hosts`.

**Nothing to tell?** Then a commit message says why, on a line of its own: `Nothing to tell: only moves code`. GitHub asks for one of the two when a pull request changes the app.

## Going live

Before the release build:

```bash
node scripts/changes.mjs live 2026-12-28 --title "Six new themes"     # changes/next/ becomes changes/2026-12-28/
git add -A changes && git commit
```

A second update on one day is `2026-12-28-2`. `release.json` in the folder holds the commit the notes stop at, and the title. The title is optional; without one the post is called "What's new" and the date.

Pick the headlines now, when it is clear what stands out, and give each a picture. A picture for the whole update is `cover.webp` (or png, jpg) in the folder.

After the update, `node scripts/changes.mjs print --for room` prints the post and names its pictures. An announcement channel shows it as a card, and **Read it all** opens the rest in the Reader. Attach the pictures in the printed order and under the printed names: the card puts a picture at the line it is named after. A person agrees before it is posted.

Notes start on 27 December 2026. Older changes are in the Git history.
