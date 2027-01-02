# Build the desktop client

The native shell lives in repository-root `src-tauri/`; `frontend/` contains its web UI. Linux and Windows are the first pilot targets. Existing macOS builds remain configured, but Apple device acceptance is outside this pilot.

## Toolchain and dependencies

Use the repository-pinned Rust toolchain (1.93, currently patch 1.93.1), Node 22.23.4 or newer in the 22.x line, **Bun 1.4.4 or newer**, and Tauri CLI 2.12.6. The Bun floor is a hard requirement: 1.3.14 and earlier carry the Brotli decoder RCE CVE-2026-111497 ("Node2Shell"), and every CI workflow and `oven/bun` image now asserts 1.4.4 with a runtime fingerprint step. Install frontend dependencies from the committed npm lockfile:

```bash
cd frontend
npm ci --no-audit --no-fund
cd ..
```

Install the native prerequisites for the target OS using the [official Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). Linux needs GTK 3, WebKitGTK 4.1, OpenSSL development libraries and the relevant packaging tools. Windows needs the supported Microsoft build tools and WebView2. Native packaging must run on the corresponding OS; a cross-compiled raw executable is not an installer acceptance result.

## Stage the pinned helper

Tauri bundles the Tailcat sidecar declared in `src-tauri/tauri.conf.json`. The repository script downloads and verifies the pinned upstream archive, or builds the pinned macOS source as documented in the script:

```bash
./scripts/fetch-tailcat-sidecar.sh
```

A universal macOS build requires both architecture-specific helpers and a universal helper combined with `lipo`; the canonical workflow contains the exact staging procedure. Do not replace checksum-pinned binaries with arbitrary downloads.

## Build

From the repository root, with the pinned Bun executable available on `PATH`:

```bash
cd frontend && npm run build:static && cd ..
node scripts/build-desktop-host.mjs
bunx @tauri-apps/cli@2.12.6 build --ci -- --locked
```

On Linux the AppImage needs one more step before the last command, see [Media parts of the AppImage](#media-parts-of-the-appimage).

On macOS, use `node scripts/build-desktop-host.mjs --target universal-apple-darwin` and stage both pinned Tailcat architectures as in the release workflow. The `build-desktop-host` step compiles and stages the Authority bundled in desktop installers. Tauri's `beforeBuildCommand` then builds the frontend with its native configuration. Do not substitute adapter-node output. See [Fresh install](FRESH_INSTALL.md) for the standalone server path.

Unless `CARGO_TARGET_DIR` overrides the destination, bundles are under `src-tauri/target/release/bundle/`; universal macOS bundles use `src-tauri/target/universal-apple-darwin/release/bundle/`.

| Platform | Configured bundle outputs | Acceptance still required |
| --- | --- | --- |
| Linux | `.deb`, `.rpm`, `.AppImage` | Install/upgrade on the advertised distro, startup, permissions and real calls |
| Windows | NSIS setup `.exe`, `.msi` | Install/upgrade, WebView2, permissions, notifications and real calls |
| macOS | `.app`, `.dmg` | Existing build path; hardware, signing/notarization remain unvalidated |

### Where the finished files are, and what is wrong with them

The [`dev` release](https://github.com/AzureFoxStudios/wabi/releases/tag/dev) gets new Linux and Windows files after a merge into `main`; the Mac file can be older. On 1 January 2027:

- **Point people to the `.deb` or `.rpm`.** The AppImage has no camera, and some videos of phones play in it without sound or not at all, see [Media parts of the AppImage](#media-parts-of-the-appimage). Files from before this was written have no microphone and no sound either, and end when a video plays.
- One person has tried the Windows app, on Windows 11 ([#575](https://github.com/AzureFoxStudios/wabi/pull/575)). Nobody has tried the Mac app.
- The Android file is a debug build with a new throw-away key each time. It cannot be installed over the one before.

### Mac: not checked on pull requests

The owner switched the Mac off for pull requests on 28 December 2026. It is to be fixed later.

- **Why:** GitHub has too few Macs. In the 30 days before, 42 of 155 Mac builds on pull requests never got one, and each of those turned the whole run red. The builds that did run found no mistake that only a Mac has.
- **What still runs:** `main`, release tags and runs started by hand build the Mac app as before.
- **The catch:** a mistake that only a Mac has shows up after the merge.
- **When `main` gets no Mac:** the development channel still gets the new Linux and Windows builds, as long as both are there. The last Mac file stays in the `dev` release for download, and `latest.json` leaves the Mac out until the next Mac build. Until then the update button of an installed Mac app says that it could not check.
- **How to bring it back:** add `{"platform":"macos-latest","args":"","artifact-platform":"macos"}` to the pull request list of `build-tauri` in `.github/workflows/build.yml`, and to `scripts/tests/test_ci_desktop_pull_requests.py`. The steps for the Mac are still there. Worth a look first: a Mac of our own as a runner, or running it only when `src-tauri/` or `crates/wabi-voice/` changes.

The RPM dependency list uses OpenSSL 3 shared-library capabilities rather than Debian's `libssl3` package name. This still requires a real installation check on the target RPM-based system.

Keep the platform-specific Android/iOS configuration files. Mobile build and device acceptance are separate; deleting their configuration is not a desktop build repair.

## Phone builds and PWA

`.github/workflows/mobile-native-build.yml` builds an **Android aarch64 debug APK** for client changes on `main`, matching pull requests, and manual runs. Download `wabi-android-aarch64-debug` from the workflow run's artifacts. It is suitable for device testing, not a signed store release. The run fails when the finished APK does not ask for the microphone, the camera and the state of the network, which a call needs. A call works while Wabi is in front: the app has no foreground service, so Android takes the microphone away when another app is or the phone is locked. The page asks for the screen to stay on during a call; **whether the Android app grants that has not been tried on a phone:** start a call and leave the phone alone for longer than its screen timeout. The Android Tauri configuration omits desktop Authority and Tailcat executables; a phone joins an existing server. iOS source/configuration exists, but this workflow does not build or sign an iOS app.

**The key of the Android app.** Android installs a new version only over one that carries the same key. As long as Wabi has none of its own, GitHub makes one up for every build and forgets it, so each new file means removing the old Wabi first. The owner ends that once, on their own computer, with `scripts/make-android-key.sh`:

- It keeps the key and its password in `~/wabi-android-key`, where only the owner and the programs they start can read them, and gives GitHub a copy in the environment `android-signing`, which lets only builds of `main` in. It shows neither. No AI runs it. When it was cut off, or GitHub lost something, running it again goes on with the same key.
- **Whoever may put something on `main` can get at the key.** Whoever has it can make an app that installs over people's Wabi, and it cannot be exchanged for another. So the owner decides who may put something there (a rule for `main` in GitHub's settings) before the key is made.
- **Two copies are needed**, and GitHub's does not count: nobody gets it back from there. Key and password lie in the same folder, so nobody else may get at a copy. Without the key no update installs any more; everybody would have to remove the app.
- From then on the file in the `dev` release carries it (`publish-dev-apk`, `scripts/sign-android-apk.sh`), and only that one. What a run keeps as an artifact, on `main` too, and the files of pull requests and branches install only after the old Wabi was removed.
- Right after the key was made, start a new run on `main` by hand: like a push, it replaces the file in `dev`. Do not repeat an old run, it would put a file with a throw-away key there.
- The run's summary says which key the file carries, and the run fails when it is another one than the repository variable `WABI_ANDROID_CERT_SHA256` names, or when GitHub has only a part of key, password and that variable. Then the file in `dev` stays as it is. By hand: `apksigner verify --print-certs FILE`. The fingerprint of the real key belongs here too, so that a change shows: not made yet.

Removing the app takes with it, on that phone, the sign-in, the keys of encrypted chats, notes that were only kept there and messages that were not sent yet. So before the one last time: sign in on another device and look whether the encrypted chats open there. They stay readable there; the older messages in them no longer open on this phone ([why](../ENCRYPTION_STATUS.md#known-gaps-with-their-state)).

The same static frontend is installable as a PWA from an HTTPS Wabi server. A successful service-worker install caches the shell and every built immutable application asset, including code for screens the user has not opened yet. On this build that is roughly 8 MiB of one-time cache storage. The shell and those screens can reopen without reaching the server; live server data and calls still require connectivity. A failed asset download leaves the previous complete worker active rather than claiming offline readiness with a partial cache. `frontend/scripts/pwa-production-smoke.mjs` verifies the full asset cache, an offline reload, and offline fetching of an unvisited code chunk in Chromium. The release workflow runs that check after the static build.

## What a page may do in the desktop app

- **Native commands answer to Wabi's own page only.** One gate (`src-tauri/src/own_page.rs`) stands in front of every command in `src-tauri/src/lib.rs`. The window `main` gets all of them while it shows the bundled app (`tauri://localhost`, on Windows and Android `http(s)://tauri.localhost`; under `tauri dev` also `http://localhost:5173`). A pop-out window (`detached-…`) on Wabi's page gets `open_external_url` and `get_platform`. Everything else is refused, also to a frame of another site inside Wabi's page: on Windows a frame is given the means to call, so the gate reads the origin the webview writes into the call. The content policy (`csp` in `tauri.conf.json`) lets no outside frame load today; the gate does not rely on that. A command's own check stays as a second lock. Plugin commands go through Tauri's permission files in `src-tauri/capabilities/` instead.
- **A new command needs nothing extra for the main window.** To let a pop-out use one, add it to `POP_OUT_COMMANDS`. `workspace_export_file` has a check of its own that would accept a pop-out, but the gate does not let one reach it. A pop-out hands its file to the main window instead, which opens the save window (`saveFor` in `panelWindows.ts`).
- **Links to other sites open in the person's own browser** (`frontend/src/lib/outsideLinks.ts`), with or without a target, by middle click and by `window.open`. `open_external_url` takes `http`, `https`, `mailto` and `tel` and nothing else; a mail link is put together anew from the address, the subject and the text, and a phone link holds a number. The shell plugin is not used: its page script would take the clicks for itself.
- **On Android nothing but Wabi's own pages gets into the window** (`may_show` in `src-tauri/src/own_page.rs`). The microphone and the camera are a right of the whole app there, and the part that shows the page gives them to whatever page asks. By itself Android also opens a link with `target="_blank"` in place of the page; `MainActivity.kt` stops that. The same link code runs in the Android app; the phone picks the browser, mail program or dialler (`visit` in `PhoneSharePlugin.kt`). A download would end nowhere in that app, so a save button opens the share sheet. `frontend/scripts/android-app-links-browser-smoke.mjs` plays the page's part in a browser. **Not tried on a phone:** allow the microphone, then tap a web link and a mail link in a message, and "How privacy works in Wabi" in the settings. Each opens in another app, and Wabi is still there when you come back.
- **A file of a community is not handed over while its address is a key** (`frontend/src/lib/openUpload.ts`). It opens in Wabi's own viewer, or is saved through the system's save window. A file without a viewer opens in the browser only if its server serves plain addresses. New code opens a file through `openUpload`, never through `open_external_url`.
- **Only a new page in `main` ends a native call.** A pop-out that opens does not.
- **The content policy lets no frame and no program of another site in.** Where the web version shows a YouTube, Spotify or Sketchfab player or a page in Glance, the app, on the computer and on Android, shows a note with a button that opens the browser (`frontend/src/lib/desktopEmbeds.ts`). STEP, IGES and 3MF models open in the app since their engine is a part of it; that was tried in Chromium under rules as strict as these, not in the packaged app. It also refuses `fetch` of a `blob:` address, so code that reads a file it made itself takes the address from `fileLinks/localFiles.ts`. What allowing an address would open up is in [the dead ends of 23 December](../plans/2026-12-23-desktop-dead-ends.md).
- **A command the app does not have fails quietly.** `frontend/src/lib/nativeCommands.test.ts` compares every call by name with the list in `src-tauri/src/lib.rs`.

`scripts/desktop-own-pages-smoke.mjs` and `scripts/desktop-dead-ends-smoke.mjs` check this in a real Linux window; the first lines of the older one say how to build and run them. Windows and macOS have not been tried. They differ in the address of the app (Windows) and in what opens the browser (`ShellExecute` on Windows, `open` on macOS). To check there:

1. Open the privacy page and click **Source code**: the browser opens, Wabi stays where it is.
2. Click a link in a message, once with the left and once with the middle button: one browser tab each time.
3. Close the browser completely, click a link again, and use Wabi while the browser starts: Wabi does not freeze.
4. Look at a YouTube link in a message and open a link with Alt+click (Glance): each shows a note, and its button opens the browser.
5. Join a call, change the microphone in the settings, sign out and in again with "remember me": native functions still answer.
6. Click a mail link and a phone link: the mail and phone programs open. Without such a program nothing may happen.
7. Switch "Files open from a plain link" off in Admin › Storage and click a link to a PDF of the community: the save window opens, and the browser does not.
8. Save something with a save button (a theme, a note, a picture in a message): the system's save window opens on every system. Drop a file on a room, and drag a room to another place in the list: both work. Drop a file on the title bar and on an empty part of the settings: Wabi stays. On a Mac also save something above 32 MB; that is expected to do nothing.

### Private access, on each system

The door on the computer answers the app alone (`src-tauri/src/tailcat_proxy.rs`, `frontend/src/lib/tunnelDoor.ts`; why and how: [the page about it](../plans/2026-12-23-desktop-tunnel-gate.md)). `scripts/desktop-tunnel-door-smoke.mjs` tries it on Linux with a real Tailcat; its first lines say how. New code asks the server with `fetch` or an ordinary element and the plain address, and never writes the key itself. Native code adds `TailcatState::key_header`. With a server that offers private access:

1. Connect, sign in, send a message from another device: it appears without a refresh. Look at pictures, play a video, open a file, upload one, open the whiteboard, make a call.
2. In a terminal: `curl http://127.0.0.1:<port>/readyz`, with the port that the card shows while the switch is on. Switch off: 403 with the name of the switch. On: the server's answer. Off again: 403 at once.
3. Right-click a picture and copy it, and copy a message with a picture into another program: no `_wabi-tunnel` in the text.
4. Disconnect and connect again: still signed in.
5. Quit Wabi while connected and open it: the usual address is back.

## Desktop resource measurements

Treat 180 MiB as an exploratory visible-idle **client** target, measured as the proportional memory (PSS) of the Tauri process and its WebKit children. Record the locally hosted Authority separately, then also report their combined total. `scripts/desktop-shell-native-smoke.mjs` records visible and minimized CPU/PSS when `WABI_IDLE_BENCHMARK_SECONDS=15` is set. Compare release builds on the same machine at the entry screen, in a normal community, during a call, and with a 3D model open. Record GPU usage with the target OS's profiler; process RSS totals double-count shared pages and are not a useful 180 MiB test.

A headless debug binary that has not created its webview is not a valid memory baseline. Package and render the release candidate before claiming a target has been met.
The local Linux debug and release package checks, including the release process breakdown, are recorded in [the local desktop build test](../testing/DESKTOP_LOCAL_BUILD_2026-09-24.md).

## CI and candidate artifacts

`.github/workflows/build.yml` is the canonical automatic main/PR/tag build. On a pull request it only checks that the desktop app builds and packages: those installers are not optimised, run on Apple silicon only on a Mac, leave out the RPM, and are named `wabi-desktop-*-unoptimised`. For installers of a branch that people can use, start the workflow by hand on that branch (`gh workflow run build.yml --ref BRANCH`). A pull request that touches nothing but the page, `changes/` or `docs/` does not start it at all (`paths` in the file is the list), and Android is built on a pull request only when `src-tauri/`, a package file or its own workflow changes. Tag pushes matching `v*` may create a **draft prerelease** only after all required jobs pass. `.github/workflows/tauri-build.yml` is a manual native diagnostic workflow and does not publish releases.

See [Release candidates](RELEASE_CANDIDATE.md) for checksums, build identity and publication gates. Build outputs alone do not certify installation, notifications, screen capture or calling. No signing or auto-update guarantee is implied by a successful build.

### Fedora packaging diagnostics

A successful Rust compile does not prove installer creation. The AppImage GTK plugin also needs the development metadata for librsvg, Ayatana appindicator and its dependencies. On recent Fedora libraries, linuxdeploy's bundled strip utility may reject `.relr.dyn`; upstream supports `NO_STRIP=1` for diagnosis ([linuxdeploy issue 72](https://github.com/linuxdeploy/linuxdeploy/issues/72)). This does not establish compatibility with older distributions. Use the pinned Ubuntu CI build for distributable Linux candidates, then test installation on the target devices.

### Media parts of the AppImage

The AppImage brings its own WebKitGTK, and that engine only finds the media parts (GStreamer plugins) that are packed with it: without them there is no microphone, no sound and no video, whatever the computer has. `bundleMediaFramework` in `src-tauri/tauri.conf.json` packs them, and `GSTREAMER_PLUGINS_DIR` names the folder they come from. `scripts/linux-appimage-media/parts.sh` fills that folder with the ones Wabi needs. For a build by hand:

```bash
sudo apt-get install -y $(scripts/linux-appimage-media/parts.sh --packages)
scripts/linux-appimage-media/parts.sh /tmp/media-parts       # Fedora: … /tmp/media-parts /usr/lib64/gstreamer-1.0
GSTREAMER_PLUGINS_DIR=/tmp/media-parts bunx @tauri-apps/cli build …
```

Without the variable the bundler takes every media part of an Ubuntu or Debian computer, the ones under the GPL too, and stops on Fedora, which keeps them elsewhere.

`scripts/linux-appimage-media/smoke.sh FILE.AppImage` runs the engine out of the finished file with a made-up microphone: it has to hear the tone, make sound, read a sound in one go, pack the pictures of a call and play a video. It also looks for parts that are not on the list, and for libraries they need that are not in the file. Run it in a container or on a build machine, never on the computer you sit at: of the packages it needs (`smoke.sh --packages`), PulseAudio pushes out the sound of PipeWire.

`node scripts/desktop-call-smoke.mjs FILE.AppImage` starts that file twice and lets the two talk to each other in a voice room, 20 rounds, on the server that comes with it. Each has to hear the other out of its speakers every time, also after a reload and when it comes later. A second file as a second word puts an older app on the other side. GitHub runs it on every Linux installer before it is published, six rounds on a pull request.

`.deb` and `.rpm` use the engine and the media parts of the system and need none of this.

The `.deb` recommends `gstreamer1.0-libav`: without it no video and no voice recording from a phone (MP4, M4A) plays on a fresh Linux Mint. `apt install ./FILE.deb` takes it along; Mint's own installer, which opens on a double click, does not. It must not become a requirement: the app updates itself with `dpkg -i`, which fetches nothing. Where the package is missing, such an update stops half-way, and `apt` refuses everything until `apt --fix-broken install`.

Known limits of the AppImage, as measured with the finished file: a video from an iPhone (HEVC) and a voice recording from a phone (M4A) do not play, other videos from phones (H.264) have no sound, because AAC is not packed. Its camera does not work: WebKitGTK 2.50 asks PipeWire's part for something that came with PipeWire 0.3.64, and Ubuntu 22.04, where the file is built, has 0.3.48. Untried: a shared screen, a USB camera without PipeWire, and a call between two people.
