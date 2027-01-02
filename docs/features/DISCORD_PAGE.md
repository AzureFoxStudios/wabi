# Discord in the desktop app

Press **Discord** in the rail and the real Discord stands over the stage: your folders, servers and rooms, signed in by yourself on Discord's own page. Press it again and Wabi is where you left it. Right click on it for **Close Discord**, which gives back all the memory it takes. The sign-in stays.

Linux and Windows. The Mac app doesn't have it yet. A browser and a phone show no button: Discord forbids being shown inside another page.

## What Wabi does and does not do with it

- Nothing of Wabi's runs in Discord's page, and none of Wabi's commands are within its reach. It is not one of Tauri's windows, because those get a script.
- What comes out is what any browser shows: the number in the title, that it is up, that somebody pressed a link, a notification that was pressed, a file to save.
- Nothing goes to a Wabi server and nothing to an AI.
- It starts when somebody presses it, never by itself.
- A link that leads out of Discord opens in your browser, never without a press. Files go to your downloads folder, never over one that is there, and on Linux Wabi says so when one has arrived. On Windows a file somebody posted comes down in your browser.
- It asks before it uses the microphone or the camera, and asks each time what to share of the screen. Wabi keeps that yes, and it counts for Discord alone, not for what Discord embeds. A right click on Discord's tile takes it back; Discord loads again for that, and a call ends.
- "Pop out" in a call opens a window of its own, under the same rules. It goes when Discord closes or loads again.
- "Close Discord" ends a call too, also when Discord hangs. So does quitting Wabi.

## Two engines on Linux, one on Windows

Windows has Chromium already (WebView2), so nothing is fetched there and there is nothing to choose. Discord gets a WebView2 of its own, with its own folder, in a child window over Wabi's. Where Wabi shows something over it, that window has a hole. Links and files open in your browser.

On Linux there are two:

| | Chromium | The system's own (WebKitGTK) |
|---|---|---|
| When | X11, and Wayland once you said yes to a restart | everywhere else |
| Pasting pictures | yes | depends on its version |
| "Paste" in Discord's own menu | yes | no, use Ctrl+V |
| Calls | Chromium can do them | no |

**Chromium** is Electron as its makers publish it, about 120 MB. Wabi fetches it once, at the first press, and runs it only if the checksum in `src-tauri/src/discord_engine.rs` fits. It needs what most desktops have anyway: NSS, GBM, CUPS, and libnotify for notifications. The `.deb` recommends them. It is a program of its own (`src-tauri/discord-page/main.js`), and its window is put into Wabi's.

**On Wayland** no program can put its window into another one's. Wabi asks whether it may start once more and draw its window through X11. If you never press into that window, the next start is the usual one again, so a window that stays black locks nobody out. The way back is in the right-click menu.

**Chromium locks every page in**, and for that it needs user namespaces. Ubuntu 24.04 forbids them to programs it doesn't know. Wabi never switches that lock off: it says so and takes the system's engine.

## Where its data is

In the app's data folder (`~/.local/share/chat.wabi.app`): `discord-engine` (Chromium), `discord-chromium` and `discord` (the sign-in, one for each engine). On Windows it is one folder, `%LOCALAPPDATA%\chat.wabi.app\discord`. Delete a folder and that part starts over.

## In the code

`src-tauri/src/discord_page.rs` has the commands and the rules for links, `discord_page_chromium.rs` and `discord_page_linux.rs` the two surfaces on Linux, `discord_page_windows.rs` the one on Windows. There the question for the microphone and the camera is Wabi's own (`DiscordAsks.svelte`), because WebView2's would let what Discord embeds have them too; the answers lie in `allowed.json` in Discord's folder. `frontend/src/lib/components/DiscordStage.svelte` says where the surface stands, and `whatCovers.ts` finds what Wabi shows over it, so a menu, a dialog or a call is never underneath.

Checks: `frontend/scripts/discord-page-browser-smoke.mjs` for the page with a made-up app, `scripts/desktop-discord-native-smoke.mjs` for the real one.
