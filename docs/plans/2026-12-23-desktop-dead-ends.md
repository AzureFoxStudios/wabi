# Desktop app: things that did nothing when you clicked them

Status: built on 23 December 2026 and merged into the audit branch at `a92bdc1`. On the audit
branch only: not in `main`, not in any released app. Built by an AI agent; an AI reviewer
tried to break it (last section). No person has reviewed it. Tried in a real window on Linux
only, **not on Windows or macOS**.

Later on 23 December, on `claude/project-vr`: the 3D engine and the STEP reader are part of Wabi, and
STEP, IGES and 3MF need no note in the app any more ([what changed](2026-12-23-code-from-wabi-only.md)).
That was not tried in the packaged app yet.

Each point was first shown in the packaged form of the app: the built web app inside the
binary, with the app's own content rules, not the dev server. The same check then ran on the
repaired app. It is `scripts/desktop-dead-ends-smoke.mjs`.

| | What was said | True? | What a person notices now |
|---|---|---|---|
| 1 | The app asks for 13 commands it does not have | Yes, 16 in fact. Nobody lost anything | Nothing |
| 2 | A file of the community, opened as a link, does nothing | Yes, on every server, not only with signed links | It opens in Wabi, or is saved, or opens in the browser |
| 3 | Mail and phone links do nothing | Yes | The mail or phone program opens |
| 4 | Players, maps and STEP drawings stay empty | Players and STEP: yes. The map: no | A short note with an "Open in browser" button |
| 4b | (found here) DXF and DWG drawings do not show either | Yes | They show |
| 5 | The older window check cannot pass | Yes, for five reasons | Nothing; the check passes |
| 6 | Other dead buttons | Four found and repaired, some written down | See below |

## 1. Commands that do not exist

Nothing was lost, because the browser's way was already doing the work or no screen used it.

| Commands | What it was for | What happened |
|---|---|---|
| `load_layout_state`, `save_layout_state` | Which panels are open | The layout was saved the browser's way as well, on this computer and on the server. It is there after a restart, before and after this change. The failed question is gone |
| `save_reminders`, `delete_reminders`, `save_burndown_chart`, `clear_binary_data`, and three the list missed: `load_reminders`, `load_burndown_chart`, `get_data_stats` | An old store for the planner | No screen used it. The planner keeps its data through `personal_planner_request`, which exists. Removed |
| `get_media_runtime_capabilities`, `get_media_transport_preferences`, `set_media_transport_preferences` | Media preferences | No screen used it. Removed |
| `list_game_screenshot_directories`, `list_game_screenshots`, `read_game_screenshot_batch`, `get_screenshot_content_hash` | Put screenshots of a game into an album by itself | No screen opened its panel, so nobody could switch it on. Removed |

**Game screenshots, if somebody wants them:** the app would need a folder the person picks in
the system's own window, remembered by the app and never named by the page; a command that
lists and reads pictures in that folder only; and a screen in the album. `lore_local_choose`
works that way for Lore folders and is the pattern to follow. A command that reads any path a
page asks for must not come back.

`frontend/src/lib/nativeCommands.test.ts` fails when the app calls a command by a name that is
not registered, a plugin's command by a name the page has no permission for, or makes a window.
It does not see what the other parts of Tauri's own library call.

`frontend/src/lib/storage.ts` and what it uses have no user left after this. They call no
command, so they stay for a later clean-up.

## 2. Files of the community

What happens on a click (`frontend/src/lib/openUpload.ts`):

- pictures, video and sound open in Glance; models and drawings in the model workspace; `.txt`
  and `.md` in the Reader;
- any other file opens in the browser if the server hands it to anybody, by its plain address;
- if the server wants a signed link, the file is saved with the system's save window;
- the name under a picture or a model ("download") saves the file. That did nothing before;
- if it does not work, a note says so.

**A signed link is a key.** It goes to no other program: not to the browser and so not to its
history. The app takes the key off before it does anything else, the viewer asks for its own,
and an error is not written down, because its text can hold the address. The check looks for
a key in everything that was opened and in every log of the app and its server. A signed link
of a community the app does not know is fetched here and shown or saved, never handed over.

A file above 32 MB goes to the downloads folder instead of the save window. The save window's
title said "workspace export"; it now says "Save a file from Wabi".

## 3. Mail and phone links

`open_external_url` takes `http`, `https`, `mailto` and `tel`, nothing else. A mail link is put
together anew from the address, `cc`, `bcc`, the subject and the text. Everything else is left
out, because some mail programs attach a file of the computer when a link says `attach=`. A
line break cannot start a second mail header. A phone link may hold digits, the marks and
spaces between them and an extension.

Any other kind of link (`xmpp:`, `ftp:`, …) that a message can hold is stopped, with a note.
Before, a click on one without a target **replaced all of Wabi with an error page**.
Since the merge that also holds for a link that is a script or a page in itself (`javascript:`,
`data:`): it was left to the window before. No screen of Wabi uses one. Saving a picture as
`data:`, such as a payment code, still works.

## 4. What the content rules keep out

The rules (`csp` in `src-tauri/tauri.conf.json`) are as strict as before. The window reported
each refusal:

| Place | What the window refused |
|---|---|
| YouTube video in a message | `frame-src https://www.youtube.com` |
| A web page in Glance (Alt+click) | `frame-src`, the page's address |
| STEP, IGES and 3MF | A program from `https://esm.sh` ("Importing a module script failed") |
| DXF, DWG, a model picked on the computer | `connect-src blob`, a file the app made itself |

Spotify, the shared YouTube queue and Sketchfab use frames in the same way. They got the same
note; they were not opened one by one in the window.

**The map is not affected.** Wabi draws it itself, without a frame. In the test it opened and
said that map pictures could not load, because the test has no internet.

DXF, DWG and local models are repaired without touching the rules: the app keeps the file in
memory and reads it from there. A DXF was opened in the window; DWG and a local model go the
same way and were not (a DWG needs a converter on the server).

### Question for the owner: let some of these in?

Nothing was opened. Each line is a choice of its own:

| To get | These addresses would have to be allowed | What that opens up |
|---|---|---|
| YouTube videos inside Wabi | `frame-src https://www.youtube.com` | Google's page runs in a box inside the app and sees that the person watches, and from which internet address. It cannot read Wabi or use the app's commands |
| The shared YouTube queue | also `script-src https://www.youtube.com` | A program of Google would run **inside Wabi itself** and could read everything on the screen. Not advised |
| Spotify | `frame-src https://open.spotify.com` | As YouTube videos, for Spotify |
| Sketchfab | `frame-src https://sketchfab.com` | As YouTube videos, for Sketchfab |
| Any page in Glance | `frame-src https:` | Every site a message links to could run in a box. Not advised: the browser is the better place |
| STEP, IGES, 3MF | `script-src https://esm.sh` | That site could change its program at any time, and it would run **inside Wabi itself**. Not advised. Better: put the 3D engine and the STEP reader into Wabi. That needs no new address, works without internet, and helps the web version too. The STEP reader may want `'unsafe-eval'`, which must not be added; that has to be tried first |

Recommended: YouTube and Spotify frames if you miss them, nothing else; and the 3D engine
built in, as a piece of work of its own.

## 5. The older window check

`scripts/desktop-shell-native-smoke.mjs` (it is in `scripts/`, not `frontend/scripts/`) stopped
at the owner's first-time set-up. It now presses "Skip set-up", as a person would. Behind that
it had four more old expectations: the marks of the selected settings page and of its close
button, a "Browse channels" button that is gone, the name of the server list's close button,
and window buttons of 40 pixels (the title bar has been 36 high for a while, so 35 and at least
44 wide is what it checks now). It passes.

## 6. Other dead ends

Every button and menu of the sidebar, the room header, the title bar's menu, the room and
message menus, the right side and the settings was clicked once in the window, and each click
after which nothing changed was looked at. The admin pages, the call screens and the planner
were only read in the code.

Repaired, because it was small:

| What | Before | Now |
|---|---|---|
| "Launch game" (Steam) | **All of Wabi was replaced by an error page** | Not offered in the app. "View on Steam" opens the browser |
| "Open in a new window" on a room or a DM | Nothing | Not offered in the app |
| "How privacy works in Wabi", and any link to a page of Wabi in a new tab | Nothing | It opens in the browser, at the community's server |
| DXF and DWG drawings, "Open on this computer" for models | Failed to load | They show |

Written down, not repaired:

- **"Open in a new window"** would need the right to make windows. A page could then make any
  window, so a command that opens only Wabi's own pop-out is the better way. The new window
  also does not know a sign-in that is not remembered.
  *Done on `design/polish-2026-12` (23 December):* the command is `open_panel_window` in
  `src-tauri/src/pop_out.rs`. Only the main window on Wabi's own page may call it. The page says which
  panel, which server, a title, and wide or narrow; the app writes the address (always `/detached`) and
  the window's name (`detached-` and a random number). No page may make a window by itself. The new
  window may only exchange events and close itself, and borrows the main window's sign-in.
- **Steam games** would need `steam://run/<number>` in the list of links the app may hand over,
  for a button and never for a link in a message.
- **"Export audience PDF" in Present** opens an empty window to print from. The app gets none, so
  it says that the browser blocked the print window (read in the code, not clicked).
- **Saving files on a Mac:** (repaired the same day up to 32 MB, see [the tunnel page](2026-12-23-desktop-tunnel-gate.md)) the part that shows Wabi on macOS cancels a download when the app
  has not said what to do with it, and Wabi has not (read in its source, not tried). If so,
  most save buttons do nothing there. Files opened from a link use the save window and should
  work.
- **Dropping files and dragging rooms on Windows:** (changed the same day, not tried on Windows, same page) the app has the setting under which Windows
  keeps drag and drop from the page (`dragDropEnabled`; from its manual, not tried).
- **Some message styling is missing.** `MessageContent.svelte` has a style block inside a condition,
  so it is made while the app runs, and the content rules refuse that (seen in the window). It
  touches small things: the lines while a message is being decrypted, the row for a message that
  cannot be read, the list of citations. Moving the block to the end of the file repairs it; another
  chat is working in that file.
- **The phone app** (Android) has the same content rules. The notes are for the desktop app
  only, because a link there may replace the app; nobody has looked.

## 7. What the review found

Another AI agent tried to open something else from a message, leak a signed link, reach a
command from another site and find something that stopped working in the browser version. None
of these four worked. It did find, and this branch repairs:

- a message could still replace the whole app with an error page (point 3 above);
- "Save the file" in Glance opened the browser on a server with plain links;
- phone numbers with spaces were refused, and an encoded comma made two mail addresses of one;
- a link that only looks like a file link made the app fetch any page, and a very big file of a
  strange server was saved without a question;
- two tests looked at less than they said.

It read the web version's code but did not click through it; the browser checks did.

## 8. What was run

On Linux, with a virtual screen, made-up accounts and a server of its own on this computer:

- the dead ends check on the app as it was (it failed at every point above) and on the repaired
  app, as a debug and as a release build: all passed. No installer was made;
- the older checks of the desktop app (own pages, shell): passed;
- desktop app 93 Rust tests, web app 4,270 tests, 709 document and script tests (160 skipped
  themselves): none failed;
- twelve browser checks of the web version (four of them, files workspace, forum, reader and workspaces,
  before the last repairs), signed file links, gallery, forum, private chats and
  the kept content of encrypted rooms among them: passed.

Not tried: Windows, macOS, the phone app, a real mail or phone program (a stand-in wrote down what
it was given), a real YouTube, Spotify or Sketchfab address, a DWG drawing.
