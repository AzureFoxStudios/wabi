# Desktop app: the private tunnel answers only Wabi

Status: built on 23 December 2026, on the audit branch only: not in `main`, not in any released
app. Built by AI agents, reviewed by another AI agent (last section); no person has reviewed it.
Tried in a real window on Linux, **not on Windows or macOS**.

The owner decided (question 45): the door that private access opens on a person's own computer,
`http://127.0.0.1:<port>`, answers the Wabi app and nobody else. A switch on that computer lets
other programs in. It is off until a person turns it on.

## What a person notices

- Nothing, if they use private access with the app alone. The second time they connect to the same
  server they are still signed in; before, every connection asked again.
- A browser, `wabi-sync` or a script that used the door gets a 403 that names the switch. The card
  (Settings › Privacy & security › Private access) says why, and the switch is there. It works at
  once, both ways, and closing it also ends what another program has open.
- A file without a viewer is saved instead of opened in the browser, which would be refused.
- Right-clicking a picture shows Wabi's own menu or none: the browser part's own menu would copy
  the address with the key.

## How: a key in the address, written in one place

Every connection gets 256 random bits. The door lets a request through when its path starts with
`/_wabi-tunnel/<key>`, takes that off and asks the server. The rest of the app
knows nothing of it: `frontend/src/lib/tunnelDoor.ts` sits where requests leave the page (fetch, XHR,
WebSocket, pictures, sound, video, styles, markup) and writes the key in at the last moment. What
the page reads back in the ways the app uses, copies or sends has it taken off again.

| Way | Places that can forget it | Why (not) |
|---|---|---|
| **Key in the path, added where requests leave (built)** | One module; a test names every new way to load | The app keeps the plain address, so what it stores, compares, logs, shows and copies has no key to leak |
| Key in the server address the app holds (as the task said) | About 150 that join it or take it apart, and other branches add more | Every forgotten one breaks a feature or leaks the key into a link, a log or a setting |
| Header | Pictures, sound and video cannot carry one | Used for the app's native requests only (Lore folders), where an address can end up in an error text |
| Cookie | None in theory | The page is another site than the door: WebKit keeps such cookies out, and a cookie for 127.0.0.1 goes to every port of the computer |
| Key in the host name, `<key>.localhost` | Very few | macOS does not reliably find such names; a wrong guess locks people out |
| Ask the system which program is connected | None | On macOS the network part of the window is a system service whose parent is not Wabi, so it needs a private call of Apple's; it cannot be tried here |

It is only switched on in the desktop app, and only once private access was used there. For
everybody else no code runs differently.

`frontend/src/lib/tunnelDoor.guard.test.ts` fails when the usual spelling of another way to
load appears (a worker, a frame, a font by address, …). It reads text and cannot see everything.

## Who gets what

| Who | Gets |
|---|---|
| Main window on Wabi's own page | The key and the switch, from the app |
| A pop-out window of the app | The key from the main window, over a channel only Wabi's own pages in this app hear. The app itself refuses it. Without that its panels would be empty |
| Another page or a frame | Nothing, and the door refuses its origin even with the key |
| The app's native code | The key as a header, for this one address |
| Other programs | 403; with the switch on, the Wabi server and nothing else |

`Host` and `Origin` are checked in both positions. With the switch on, a request without a key is
also refused when the browser says that a page of another site made it (`Sec-Fetch-Site`,
`Referer`): a picture in a foreign page sends no `Origin`. The door never follows a redirect.

## The setting

`tailcat_access.json` in the app's settings folder. Missing, unreadable, damaged or anything but a
plain `true` means closed. Opening waits until the choice is saved. Closing does not: if it cannot
be saved the file is deleted, and if that fails too the card says that the door opens again at the
next connection.

`tailcat_ports.json` remembers which port a server had, by a hash of its Tailcat address. The same
server gets the same address again, and with it its sign-in and settings. If the port is taken or
the server's Tailcat address is new, there is a new port and a new sign-in, as before. While the
tunnel is not there, the app sends nothing to such an address, because another program can take
the port. Typing the address for a server of your
own, or hosting there, lifts that; picking an old entry in the server list does not.

## What it does not protect

- **The Tailcat program's own port.** It opens a SOCKS port on the same computer, without a
  password. Its version 0.4.0 has no setting for one, no socket file, and no way to carry many
  connections without a port. A program that finds it can use the tunnel in both positions. The
  card says so. Closing it needs a change in Tailcat.
- **A program that runs as the same person** can also change the settings file, or start Tailcat
  with the key it keeps in that person's folder. The door is for programs that just try the
  address, other accounts of the computer (they can still find the SOCKS port), and web pages.
- **The key is in the browser part's disk cache** until that is cleaned, because pictures are kept
  under their address. It is worthless once the tunnel ends. The app closes that folder to other
  accounts of the computer before a key exists (Linux; the other systems do that themselves).

## Found on the way

- **Connect right after registering did nothing** when the server had no address yet. It asks
  again and says so.
- **Tailcat sometimes hangs when the same computer connects again** soon after it left. Seen
  without Wabi in 1 of 24 tries. The app then shows no rooms, or says that the tunnel did not
  connect; connecting once more helped. Not repaired: it is in Tailcat.
- **The server may get a new Tailcat address when it restarts.** Then the app has a new port too.

## Save buttons on a Mac, and dropping files (C and D)

Read in the source of wry 0.54.4 and tauri-runtime-wry 2.10.1:

- **Mac:** `navigation_policy` cancels every download when the app gave no handler, and Wabi gave
  none. So all save buttons did nothing. They now open the system's save window, on every system
  (`outsideLinks.ts`). Above 32 MB the old way is kept, so **that still does nothing on a Mac**
  (call recordings have a way of their own).
- **Dropping:** the window's drop handler always takes the event. On Windows it also switches off
  the page's drag and drop, so dragging rooms could not work. Not only there: on Linux the page got
  no `drop` either (tried with a second program). Wabi never used that handler; it is off
  (`dragDropEnabled`). Without it a stray file opened **in place of Wabi** on Linux, so the page
  now refuses it and the window goes to no `file:` address.
- **On Linux a dropped file still arrives without its content** in that trial: the event comes,
  the list of files is empty. Whether a real file manager does better is not known.
- **"Export audience PDF"** is not repaired. It needs a window to print from. macOS prints only
  through the app, so it needs a native command that prints Wabi's own page with the slides in it.

## What was tried

`scripts/desktop-tunnel-door-smoke.mjs`: the app under Xvfb, a real Tailcat 0.4.0 with its relay on
the same computer, a real server with made-up accounts. Sign-in, messages both ways, the live
connection, upload, pictures, sound, a posted file, nine workspaces (whiteboard, calls page, Lore,
planner and files among them), a native Lore request, a pop-out window, copying, the switch, a
second connection. Every request the page made to the door had a key, and no log of the app or the
server held it. Another program and four kinds of web page were tried against both positions.
`frontend/scripts/tunnel-door-browser-smoke.mjs` tries 22 ways to load in Chromium.

Not tried: Windows, macOS, a call with sound over the tunnel, a video file, a drawing on the
whiteboard, an AI answer, a custom emoji. They use the same ways out of the page.

Last run, after the review: 108 tests of the desktop app and 717 document and 181 script tests, none
failed; 4,350 tests of the web app, where only the spreadsheet file fails, because its package cannot
be downloaded in this sandbox; 2,285 tests of the server, 3 failed (no file of the server is changed
here, and the three are known from the audit's earlier runs). The checks of the desktop app's own
pages, dead ends and shell passed. Tailcat was built from the source of the pinned version.

## Review

Another AI agent tried to get in from another program and from a web page, to find the key, and to
find something that stopped working. It did not get through the closed door and found the key in no
log, link or message. What it proved wrong is repaired and has a test or a step in the check:

- when the tunnel died by itself, the app kept sending the key and the sign-in to whatever took the
  port. The card now tells the page, and the app goes back to the usual address;
- an old entry of the tunnel in the server list did the same with one click;
- a browser part that keeps connections (Chromium, so probably Windows) was refused after
  connecting again. No connection outlives its tunnel now;
- "Download" in Lore saved Wabi's own start page under the file's name. It had a wrong address
  before this work and saved nothing. It saves the file now; tried with another file of the server,
  not with a Lore project;
- a download link to the door could replace Wabi with the 403 text;
- closing the switch did not end a download of another program;
- the test that watches for new ways to load promised more than it does.

Left as it is: if the app is killed, its Tailcat program goes on running with its port open. That
was so before. If the tunnel dies, the app notices it when the card is opened or the page loads
again, not at that moment; until then its port stays taken by the app.
