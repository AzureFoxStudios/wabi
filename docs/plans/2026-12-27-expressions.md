# Wabi expressions and suggestions

Implementation and verification notes for the local integration branch, 27 December 2026.

## Review boundary

The comparison starts at upstream main `ecc5a2b879b257afc45d4b4a4e15364e2bd02dea`. Main already has update 3 and Claude’s named emotes. The local integration includes Claude’s forum and Reader work (`225745610`) and emoji group data (`54622e5fd`). The resulting reference tree is `b684ec3fc`. The room spoiler fix is a separate commit, `fb7838940`. The original Wabi checkout and its unrelated edits were left alone.

Claude coordinated the integration in [sabi-forum](https://wabi.chat/), thread `post_45af`. [Bot permissions and pack management](2026-12-27-mcp-stickers.md) records the current MCP limits and a proposed approval model. This branch changes no roles or tools. Review and deployment are separate decisions.

The previous handoff describes two ZIPs, 272 installed Sprouts and Pip stickers, 6,475 aliases and a set of tests. Neither source archive was accessible in this session. These changes were developed against repository source. No equivalence to the old patch is assumed. No production pack inventory, messages or installation were changed to test the feature.

## What to try

1. In chat, try `:joy:`, `:sob:`, `:heart:` and `:skull:` between words. Type `:jo` and choose a completion. A standard selection inserts the Unicode character. Custom images stay inline. Exact matches take priority over prefixes. Escaped text, times, URL internals and code stay literal. Older named messages and explicit large emoji messages remain readable.
2. If the server also has an emote named `joy`, type `:custom/joy:` to address the upload. A sticker occupies a whole message. Try `:pals_tea` or `:sticker/tea` on an empty line. Enter accepts the completion. A separate send action sends it. A server copy whose name collides with the built-in pack is reachable as `:sticker/custom/pals_tea:`.
3. In the picker, jump to faces, flags or a server collection without changing tabs. Search includes the tone variants that are omitted from the default scrolling view. The picker remembers favorites, recently chosen items and playback options on the device per server and account. Ambiguous older unscoped IDs are left alone to avoid treating one account’s library as another’s.
4. Choose **Stickers → Parcel Pals**. Sending from the picker preserves an unfinished chat draft. Use Stop, Replay, Replay with sound or the full-screen button on a received sticker. Escape or Close returns focus. Animation can be disabled. Wabi’s and the operating system’s reduced-motion preferences take precedence. Manual replay remains available.
5. The first visit is silent. If enabled, automatic sound is limited to a new, visible built-in sticker, at most once per arrival during the session. The browser may require a user gesture. Loops never repeat a cue automatically. Server uploads need a deliberate replay with sound. Hidden spoilers defer sticker media reads until reveal. The separate room snapshot fix passes the server’s cover policy to the sender before an optimistic message renders.

## Where completions live

[SuggestionList](../../frontend/src/lib/suggestions/SuggestionList.svelte) owns the active row, listbox semantics, viewport placement, outside dismissal and scrolling. [Providers](../../frontend/src/lib/suggestions/providers.ts) return ordered rows with stable keys, a replacement start and an insertion or editor transaction. A provider may decline a request. The host keeps its own permission checks, selection and draft. Text uses UTF-16 offsets to match the editor APIs.

Up and Down wrap. Page Up and Page Down move six rows. Enter, Tab or a tap accept a row. Escape closes. Modifier chords, input method composition and Shift+Tab stay with the editor. The active row is kept in view without scrolling the message behind it. A manual popover follows the visual viewport. On touch screens the choices use at least 44 pixels of height. The common ranking helpers score before limiting, retain ties in provider order and handle exact, prefix and substring matches. Shortcode completion narrows to prefixes. Providers may filter text or retain document context before scoring.

### Surface audit

| Surface | Shared behavior and intentional host decisions |
|---|---|
| Chat and composer editing | `TextSuggestions` combines commands, expressions and references. Starting a slash command is chat-only. Member and channel suggestions use permitted local data. Guests do not receive name-only directory rows. Handles, shared games and Claude’s `^` references keep their own lookup and target metadata. |
| Forum post, reply and message-row editing | Prose providers handle emotes and references. Completions do not send. A sticker is a new message and cannot replace an edited text message. |
| Wiki, collaborative documents and Notes | `WritingSuggestions` connects the list to CodeMirror. Changes go through the editor’s transaction and undo path. Notes use a facet for `[[page]]` links, preserving aliases and explicit Ctrl+Space. Read-only editors, links and code spans keep their native behavior. |
| Chat search and Settings | `by:` quotes authors from available messages and `has:` offers supported media filters. Settings uses the same list over its role-filtered index and clears a search before the dialog can close. |
| Games, Lore history, custom emoji folders and compact map | `ValueSuggestions` replaced browser datalists and place chips. Text fields retain their validation. Map results select by ID. Its full directory keeps its own buttons and shares ranking and keyboard navigation. |
| Spreadsheet formulas | The shared popup accepts a function on Tab. Enter still commits the cell. |
| Reactions, quick reactions and the picker | Search and keyboard helpers are shared. Reactions and inline insertion omit GIF and sticker sends. A windowed two-dimensional grid keeps section jumps, visible rows, focus and favorites stable. |
| People, groups, direct messages, jump palette | Persistent results use the common movement and scroll rules. Their existing action buttons, Tab order and multiselect semantics remain. A highlighted directory entry cannot by itself add a member. |

Wabi’s slash **Insert** menu for editor blocks is an action menu. Programming-language completion, browser login autofill, persistent file and commit filters, review proposals, revision lists and compression advice have separate semantics. They are outside the text insertion popup. Optional plugins can supply their own UI. The audit covers the checked-in web client, including its Tauri frontend. It does not claim parity for third-party plugins or the terminal client.

## Pack authors

Parcel Pals follows red panda courier Miso and bluebird Bean through a parcel surprise, paper-plane flight, umbrella rescue, tea splash, nap, wrong turn, celebration and delivery of a heart. The set has two stills, three one-shot animations, three loops, six posters and five separate original sound effects. The renderer draws poses, props and movement frame by frame. The preview decodes the exported WebPs and mixes the same five tracks.

**Install a downloaded copy on a test server.** Unzip the pack first. In **Settings → Emojis → Add several at once**, choose **Sticker** and select only the eight WebPs in `stickers/`. Keep the filenames for the shortcodes. Use a common folder name. Check the listed results for collisions. The server handles individual uploads, so review the receipt for partial progress. `manifest.json` records the links to the six posters and five standalone WAVs. Uploading previews or WAVs separately is unnecessary.

**Add a sound to your own sticker.** In the single upload form choose Sticker and an animated WebP. Select Play once or Loop. Choose an optional mono or stereo 16-bit PCM WAV at 8–48 kHz, up to five seconds. Listen to the preview or remove it before uploading. The final combined file must fit the server’s 2 MiB limit. The sound travels with the picture and can be extracted by anyone with access to the file. Do not include private recordings.

[WebP support](../../frontend/src/lib/stickers/webp.ts) uses one optional Wabi `WBS1` chunk after the image data, following [RFC 9649 on unknown chunks](https://www.rfc-editor.org/rfc/rfc9649.html#section-2.7.1.6). It contains a normalized PCM WAV. Image-only readers can ignore it. Re-encoding the WebP may discard it. The player validates lengths, sample format, rates, channels and duration before creating the audio buffer. Uploaded files supply no external audio URL. Wabi signs the existing image read. This needs no durable record change. Existing GIF and APNG animations use their native loop behavior. The sound authoring controls are specific to animated WebP.

**Ship a built-in pack.** See [the catalog](../../frontend/src/lib/stickers/catalog.ts) and [Parcel Pals manifest](../../frontend/src/lib/stickers/parcel-pals.json). Register an immutable pack ID, version and globally unique shortcode names. Under `frontend/static/stickers/<id>/` include `<item>.webp`, `<item>-still.webp` for each animation, and `<item>.wav` for each sound. Match the declared loop count and duration. Keep sound files below 512 KiB and combined export size below 2 MiB. Both the catalog name and asset must match before a built-in track can play. Keep published paths stable for history.

From `frontend/`, with the project dependencies, Chromium and ffmpeg available, regenerate only when artwork changes.

~~~sh
node scripts/stickers/render.mjs
node scripts/stickers/render.mjs --sheet=/tmp/parcel-pals.png
node scripts/stickers/render.mjs --timeline=/tmp/parcel-timeline.png
node scripts/stickers/preview.mjs /tmp/Parcel-Pals.mp4
~~~

## Verification on Ronin

All servers in these tests used disposable data on loopback. The browser ran in a private virtual display in windowed mode. Test accounts sent messages through the real Authority. The main chat run used the static build served by the debug executable. Development runs used Vite for fixtures and optional editor hosts.

| Check | Result |
|---|---|
| `bun run test` | 4,924 passed, 0 failed, 3 existing storage tests skipped, 549 files |
| `cargo test --locked -p wabi-server --lib -- --test-threads=3` | 793 passed, 0 failed, 3 ignored subprocess helpers |
| `bun run check` and `bun run check:i18n` | 0 errors, 64 warnings in 31 files. English, Spanish and Thai keys match. |
| `STATIC_BUILD=1 bun run build` | Static site prepared successfully, offline asset revision `88ab773d512e5fb8` |
| `expressions-browser-smoke` | 18 checks including real delivery and editing, reaction toggles, explicit motion settings, hidden spoilers, missing sound fallback, animation frame differences, alpha transparency, dialog focus, export and mobile interaction |
| `sticker-uploads-browser-smoke` | 4 checks. The second server accepted all 8 exported WebPs. A different account replayed a 1.48 second sound at 24 kHz after reload. The colliding, uploaded copy kept its own sound. |
| `suggestions-browser-smoke` | 11 checks across access changes, search, composition, map, games, Lore, Settings, Notes, documents and sheets |
| Regressions | The browser scripts for group hub, Notes workspace, emoji names, reference suggestions, forum jumps, wiki workspace, Reader and role reactions passed. The forum jump assertion now waits for the unread counter’s scroll event. It passed twice. |

The included preview is 17.95 seconds at 20 frames per second. Six WebPs decoded to 258 animation frames. Each of the five audio tracks was compared with the decoded preview at its intended offset, with normalized correlation above 0.996. Browser evidence measures a running audio context, decoded signal and a native start call. It cannot establish physical speaker volume or routing.

### Search and rendering load

The catalog provides 7,377 unique names for 3,938 of the 4,284 stock entries. Run `node scripts/emoji-tone-groups.mjs` from `frontend/` after an upstream catalog update. The 1,898-item grouped browse view avoids repeating every tone variant. Searching remains available across the catalog. Stock glyph appearance depends on installed fonts. Some nonstandard catalog entries still require optional artwork.

`bun run scripts/expressions-benchmark.ts` adds 10,000 custom emotes and 10,000 stickers to the stock catalog. The first lookup is recorded separately. Each warm series uses 120 samples. Times in milliseconds reflect one run on a shared machine.

| Lookup | First | Median | 95th percentile |
|---|---:|---:|---:|
| Inline completion | 2.219 | 0.162 | 0.258 |
| Sticker completion | 3.960 | 0.203 | 0.253 |
| Emote picker | 46.568 | 1.077 | 1.791 |
| Sticker search | 20.911 | 0.751 | 1.166 |
| Reaction search | 2.197 | 1.117 | 2.043 |
| Sticker search matching all 10,000 | 10.815 | 2.375 | 3.545 |

The browser ran against 24,342 entries including bundled items. For each 10,000-result grid, End focused item 9,999. The DOM contained 117 emote buttons at the top and 91 at the end, or 32 and 24 for stickers. The last run measured 83.6 ms and 43.0 ms respectively from the first search through two animation frames. The generated rows reuse one image, so this exercises search, layout and scrolling. It does not measure fetching thousands of different images.

### Reproducing the checks

Use the repository’s locked dependencies and toolchains. This run used Bun 1.4.4, Node 22.23.4, Rust 1.93.1 and Chrome for Testing 149.0.7827.55. Start with an isolated checkout and a working Chromium installation. From the repository root, after installing the frontend dependencies, run these checks.

~~~sh
(cd frontend && bun run check && bun run check:i18n && bun run test && STATIC_BUILD=1 bun run build)
cargo build --locked -p wabi-server
cargo test --locked -p wabi-server --lib -- --test-threads=3
export WABI_SMOKE_SERVER_BINARY="$PWD/target/debug/wabi-server"
unset WABI_E2E_URL
export WABI_E2E_SHOTS="$(mktemp -d)"
cd frontend
WABI_SMOKE_STATIC=1 node scripts/expressions-browser-smoke.mjs
export WABI_SMOKE_STICKER_PACK="$(find "$WABI_E2E_SHOTS" -name Parcel-Pals-v1.zip -print -quit)"
test -s "$WABI_SMOKE_STICKER_PACK" && node scripts/sticker-uploads-browser-smoke.mjs
node scripts/suggestions-browser-smoke.mjs
bun run scripts/expressions-benchmark.ts
~~~

If the Cargo target directory is overridden, set `WABI_SMOKE_SERVER_BINARY` to that executable. Each new check rejects a live server override. To repeat the windowed run, the handoff includes the small Playwright launch adapter in `Review/headful.mjs`. Copy it to `frontend/` alongside `node_modules` and run each browser script with `node --import ./headful.mjs` in a graphical session. `WABI_BROWSER_EXECUTABLE` can select a particular installed Chromium. Assertions use the repository test scripts directly.

### Remaining checks

- Test on physical iOS, Android and native desktop clients. The current evidence uses Chrome at 1280×900, 390×844 and 320×568 plus a 568×320 landscape viewport. It covers light and dark themes, touch emulation and simulated reduced motion. Hardware keyboards, speech output, software keyboard resizing and cross-origin native media still need on-device review.
- Map data, the Games library, the Lore path list, guest visibility changes and large catalogs use fixtures. No external Steam account or Lore service participated. Real stock and uploaded sticker sends, upload permissions, persistence and multi-account delivery used local Wabi servers.
- Some development checks logged a missing optional launch-page endpoint. Teardown also produced display and WebSocket disconnect messages. The acceptance scripts completed, and the three feature reports contain no browser page exceptions.
- Review translations in context. The interface keys cover English, Spanish and Thai. The pack’s artwork titles and search tags are in English.
- Before any release, reconcile the earlier ZIPs if recovered and verify the installed packs and previous messages in an authorized environment. Keep existing catalog IDs and ownership. No production rollout, role changes or pack installation are included.
