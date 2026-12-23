# Project VR: ratings and customization

Status: 23 December 2026. A plan with questions. **Nothing was built.** Written by an AI agent from
the audit branch at `e89f82d`; no person has reviewed it.

## What the card says

Board card `task_53ef8fde475248969da9bd4c71d293f3`, priority high. All of it:

- Title: "Project VR: ratings and customization"
- Description: "for teachers"
- No notes, no checklist, no linked card or page.

The same person wrote the card "standarized tests" one minute later, also without a description. The
two may belong together; nothing says so. No other card title or wiki page on the board, and no file
here, mentions a VR project.

## Why nothing was built

The points that decide everything are open: what "Project VR" is, who rates, what is rated, and what is
customized. The card fits at least three different things:

| | Reading | Where the work would be |
|---|---|---|
| A | A project of its own, a VR app or lessons for teachers. The board only keeps track of it | Outside this repository |
| B | Wabi for classes: look at a 3D model from a room in a headset, and rate it | Here |
| C | Teachers rate or grade the work of students | Here, but it is a different feature: grades are private, ratings are not |

A is the agent's guess, because "Project VR" reads like a name and Wabi has nothing by that name. It
is only a guess. Building B on a guess would add stored records that Wabi must then read forever.

## What exists today

| Part | Today | Source |
|---|---|---|
| VR | None. The only trace: the Sketchfab frame may use a headset (`xr-spatial-tracking`) | `ModelViewportTab.svelte` |
| 3D viewer | Opens models to look at and measure, never to edit (AGENTS.md rule 12) | `plugins/ModelViewer3D.svelte` |
| **3D engine** | **Loaded from another host (`esm.sh`) when a model opens**, as is the STEP/IGES reader. The packaged desktop app cannot load the engine | `THREE_BASE` in `ModelViewer3D`, `OcctCadViewer`, `ThreeMFViewer`, `model-loader.worker.ts`; `OCCT_MODULE_URL` in `occtCad.worker.ts` |
| Ratings | None. A gallery work, which can be a 3D model, takes written comments pinned to a place | `api/gallery.rs`, `projections/gallery.rs` |
| Forum votes | Every click adds one, so one account can count many times. Another chat is repairing this. Not a pattern to copy | `apply_post_voted` in `projections/forum.rs` |
| Reactions | Stored per message, account and emoji, so the same emoji from one account counts once. Guests cannot react | `composite_key` in `projections/reactions.rs` |
| Viewer settings | Grid, axes, rig, rotation and animation. Only the loading mode is remembered, on that device | `ModelViewerSettingsMenu.svelte`, `modelViewerHelpers.ts` |
| Project workspace | Board, schedule, wiki, files (Lore projects) and the assistant. Nothing in it is rated | `ProjectWorkspace.svelte` |
| Teachers | No such role. The README names classrooms as one group Wabi is for | `README.md` |

## Design, if the answer is B

Three separate pieces. Each is useful without the others.

### 1. Ratings on gallery works

- One to five stars on a work in a gallery room. The work shows the average and the number of people.
- **One per account.** Rating again replaces the old one; it can be taken back.
- Stored as a record of its own, with room, work and account as its key. A repeated request or a replay
  can then never count twice. Average and number are worked out from those records, never kept as a
  running total.
- `GalleryWorkRecord` does not change. The new record starts with a version header
  (`wabidb::format::versioned`) and gets golden bytes (AGENTS.md rule 5).
- The server refuses guests and AI accounts, as it does for forum votes. It also refuses the author of
  the work, and anyone who is banned, timed out or muted there. The write goes through
  `require_contribution_write`, so in an Announcement channel only staff can rate.
- Not in private chats. The server can read a rating, and an encrypted room must not gain a readable
  record about its members.
- Everyone sees average and number; each person sees their own stars. The screen must also say that
  the server's operator can find out who gave what.
- Deleting a work, a room or an account removes its ratings.

### 2. Looking at a model in a headset

- A "View in VR" button in the 3D viewer, shown only when the browser reports a headset. Walk around
  and look; no editing, no shared presence, no recording of head or hand movement.
- **First the 3D engine has to come from the Wabi server itself.** Today it is a third-party download;
  a headset mode must not build on that. This step helps everybody: 3D would work without that host,
  and could work in the desktop app.
- The browser allows this only on a secure address (HTTPS), so a plain address on a home network will
  not do.
- It cannot be proven here. It needs a person with a headset.

### 3. Customization

- For the person looking: background, light, grid and starting size, remembered on their device.
- For the author of a work: the view it opens with. That is a second record beside the work. The model
  file is never changed.
- Community colours exist already. No second theme system.

### The three questions of docs/VISION.md

1. *In the way of someone who only wants to talk?* No, if all of it stays in the gallery and the viewer.
2. *Harder to install, back up or restore?* No new file or setting: ratings live in WabiDB. Serving the
   3D engine makes the program larger; measure that before deciding.
3. *Do the words about privacy match?* Only with the sentence about the operator in piece 1.

### Reading C is not a small variation

Grades about a student may be seen by that student and the teacher only. That needs a teacher role for
one room, private results, a way to correct them, and rules for children's data. It should have its own
plan. The ratings above must not be used as grades.

## Steps, if the answer is B

1. Serve the 3D engine and the STEP/IGES reader from Wabi. Proof: open each model type in a browser
   with every other host blocked.
2. Ratings in the store: record, golden bytes, replay, and tests for twice, change, take back and delete.
3. Ratings on the server: one test for each refusal (guest, AI, author, muted, private chat, no access).
4. Ratings on the screen: keyboard and screen reader, desktop and phone, en/es/th, a browser check.
5. Viewer settings remembered on the device.
6. The headset button, with a session on a real headset before anyone calls it working.

Steps 2 and 3 touch stored records and who may do what, so a second AI should review them. Steps 1 and
5 do not depend on ratings.

## Questions for the owner

The first one decides whether the others matter.

1. **What is Project VR: something of its own (A), a part of Wabi (B), or grading (C)?** Recommended:
   if it is its own thing, give it its own Project room and move the card there.
2. **Who is "for teachers"?** Do teachers use it with a class, or do teachers rate it? Recommended:
   write one sentence on the card: "A teacher opens … and can …".
3. **What gets rated?** Recommended: works in a gallery room, nothing else at first. Never people.
4. **May everyone see who gave which rating?** Recommended: no, only average and number.
5. **What should be customizable?** Recommended: only how a model is shown, not the model.
6. **Which headset is there to test with?** Recommended: no headset button before there is one.
7. **Does "standarized tests" belong to this?** Recommended: a card and a plan of its own.
8. **Should step 1, the 3D engine from Wabi's own server, happen anyway?** Recommended: yes, as a card
   of its own, whatever Project VR turns out to be.

## Chosen by the agent, the owner can change it

- Plan only. The card stays open and was not edited.
- Step 1 was not started, because this card does not ask for it.
- No line in `docs/PROJECT_STATUS.md`, because nothing a person can use has changed.
