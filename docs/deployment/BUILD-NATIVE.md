# Build the desktop client

The native shell lives in repository-root `src-tauri/`; `frontend/` contains its web UI. Linux and Windows are the first pilot targets. Existing macOS builds remain configured, but Apple device acceptance is outside this pilot.

## Toolchain and dependencies

Use the repository-pinned Rust toolchain (1.93, currently patch 1.93.1), Node 22.23.4 or newer in the 22.x line, **Bun 1.4.4 or newer**, and Tauri CLI 2.11.4. The Bun floor is a hard requirement: 1.3.14 and earlier carry the Brotli decoder RCE CVE-2026-111497 ("Node2Shell"), and every CI workflow and `oven/bun` image now asserts 1.4.4 with a runtime fingerprint step. Install frontend dependencies from the committed npm lockfile:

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
bunx @tauri-apps/cli@2.11.4 build --ci -- --locked
```

On macOS, use `node scripts/build-desktop-host.mjs --target universal-apple-darwin` and stage both pinned Tailcat architectures as in the release workflow. The `build-desktop-host` step compiles and stages the Authority bundled in desktop installers. Tauri's `beforeBuildCommand` then builds the frontend with its native configuration. Do not substitute adapter-node output. See [Fresh install](FRESH_INSTALL.md) for the standalone server path.

Unless `CARGO_TARGET_DIR` overrides the destination, bundles are under `src-tauri/target/release/bundle/`; universal macOS bundles use `src-tauri/target/universal-apple-darwin/release/bundle/`.

| Platform | Configured bundle outputs | Acceptance still required |
| --- | --- | --- |
| Linux | `.deb`, `.rpm`, `.AppImage` | Install/upgrade on the advertised distro, startup, permissions and real calls |
| Windows | NSIS setup `.exe`, `.msi` | Install/upgrade, WebView2, permissions, notifications and real calls |
| macOS | `.app`, `.dmg` | Existing build path; hardware, signing/notarization remain unvalidated |

The RPM dependency list uses OpenSSL 3 shared-library capabilities rather than Debian's `libssl3` package name. This still requires a real installation check on the target RPM-based system.

Keep the platform-specific Android/iOS configuration files. Mobile build and device acceptance are separate; deleting their configuration is not a desktop build repair.

## Phone builds and PWA

`.github/workflows/mobile-native-build.yml` builds an **Android aarch64 debug APK** for client changes on `main`, matching pull requests, and manual runs. Download `wabi-android-aarch64-debug` from the workflow run's artifacts. It is suitable for device testing, not a signed store release. The Android Tauri configuration omits desktop Authority and Tailcat executables; a phone joins an existing server. iOS source/configuration exists, but this workflow does not build or sign an iOS app.

The same static frontend is installable as a PWA from an HTTPS Wabi server. A successful service-worker install caches the shell and every built immutable application asset, including code for screens the user has not opened yet. On this build that is roughly 8 MiB of one-time cache storage. The shell and those screens can reopen without reaching the server; live server data and calls still require connectivity. A failed asset download leaves the previous complete worker active rather than claiming offline readiness with a partial cache. `frontend/scripts/pwa-production-smoke.mjs` verifies the full asset cache, an offline reload, and offline fetching of an unvisited code chunk in Chromium. The release workflow runs that check after the static build.

## What a page may do in the desktop app

- **Native commands answer to Wabi's own page only.** One gate (`src-tauri/src/own_page.rs`) stands in front of every command in `src-tauri/src/lib.rs`. The window `main` gets all of them while it shows the bundled app (`tauri://localhost`, on Windows and Android `http(s)://tauri.localhost`; in debug builds also `http://localhost:5173`). A pop-out window (`detached-…`) on Wabi's page gets `open_external_url` and `get_platform`. Everything else is refused, also to a frame of another site inside Wabi's page: on Windows a frame is given the means to call, so the gate reads the origin the webview writes into the call. The content policy (`csp` in `tauri.conf.json`) lets no outside frame load today; the gate does not rely on that. A command's own check stays as a second lock. Plugin commands go through Tauri's permission files in `src-tauri/capabilities/` instead.
- **A new command needs nothing extra for the main window.** To let a pop-out use one, add it to `POP_OUT_COMMANDS`. `workspace_export_file` has a check of its own that would accept a pop-out, but the gate does not let one reach it.
- **Links to other sites open in the person's own browser** (`frontend/src/lib/outsideLinks.ts`), with or without a target, by middle click and by `window.open`. `open_external_url` takes `http` and `https` only; `mailto:` and `tel:` links do nothing, as before. The shell plugin is not used: its page script would take the clicks for itself.
- **A file of a community is not handed over while its address is a key.** A signed file link, or a file of a server that asks for one, stays in the app: such a link does nothing in the desktop app, and the download buttons save the file. A file of a server that serves plain addresses opens in the browser.
- **Only a new page in `main` ends a native call.** A pop-out that opens does not.
- Frames inside the page (video players, maps, Glance) are not touched. The content policy names no outside frame, so in the packaged app they probably stay empty; nobody has looked yet. A link inside a frame that asks for a new window does nothing.

`scripts/desktop-own-pages-smoke.mjs` checks this in a real Linux window; its first lines say how to build and run it. Windows and macOS have not been tried. They differ in the address of the app (Windows) and in what opens the browser (`ShellExecute` on Windows, `open` on macOS). To check there:

1. Open the privacy page and click **Source code**: the browser opens, Wabi stays where it is.
2. Click a link in a message, once with the left and once with the middle button: one browser tab each time.
3. Close the browser completely, click a link again, and use Wabi while the browser starts: Wabi does not freeze.
4. Play a YouTube video in a message and open a link with Alt+click (Glance): write down whether each one shows inside Wabi or stays empty.
5. Join a call, change the microphone in the settings, sign out and in again with "remember me": native functions still answer.

## Desktop resource measurements

Treat 180 MiB as an exploratory visible-idle **client** target, measured as the proportional memory (PSS) of the Tauri process and its WebKit children. Record the locally hosted Authority separately, then also report their combined total. `scripts/desktop-shell-native-smoke.mjs` records visible and minimized CPU/PSS when `WABI_IDLE_BENCHMARK_SECONDS=15` is set. Compare release builds on the same machine at the entry screen, in a normal community, during a call, and with a 3D model open. Record GPU usage with the target OS's profiler; process RSS totals double-count shared pages and are not a useful 180 MiB test.

A headless debug binary that has not created its webview is not a valid memory baseline. Package and render the release candidate before claiming a target has been met.
The local Linux debug and release package checks, including the release process breakdown, are recorded in [the local desktop build test](../testing/DESKTOP_LOCAL_BUILD_2026-09-24.md).

## CI and candidate artifacts

`.github/workflows/build.yml` is the canonical automatic main/PR/tag build. Tag pushes matching `v*` may create a **draft prerelease** only after all required jobs pass. `.github/workflows/tauri-build.yml` is a manual native diagnostic workflow and does not publish releases.

See [Release candidates](RELEASE_CANDIDATE.md) for checksums, build identity and publication gates. Build outputs alone do not certify installation, notifications, screen capture or calling. No signing or auto-update guarantee is implied by a successful build.

### Fedora packaging diagnostics

A successful Rust compile does not prove installer creation. The AppImage GTK plugin also needs the development metadata for librsvg, Ayatana appindicator and its dependencies. On recent Fedora libraries, linuxdeploy's bundled strip utility may reject `.relr.dyn`; upstream supports `NO_STRIP=1` for diagnosis ([linuxdeploy issue 72](https://github.com/linuxdeploy/linuxdeploy/issues/72)). This does not establish compatibility with older distributions. Use the pinned Ubuntu CI build for distributable Linux candidates, then test installation on the target devices.
