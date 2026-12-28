# Profile designs and presentation

## Maturity

This page was written for a working tree of 2026-09-28. The code is in `main` now;
the acceptance checks it lists are open. It extends the existing Profile settings, name-style addon and
profile cards. Independent Wabi Authorities still own separate accounts and
profile media; importing a design does not federate identities or files.

The artist-facing export recipe and downloadable templates are in the
[artist guide](PROFILE_ARTIST_GUIDE.md). The same guide is available from Profile
settings without requiring an artist to browse the repository.

## Create, preview, publish and share

Profile settings now contains a name-design studio with editable typography,
two-color gradients, bounded glow, slow shimmer and solid, gradient or outline
nameplates. Five starting designs can be edited. Previews show the draft in a
message, People row and profile context. Saving remains an explicit action.

**Export design** produces a version 1 Wabi design JSON file; **Import design**
loads a local draft. The file contains a title and declarative name/plate values,
with no account identifier, biography, media URLs or executable CSS. Files are
limited to 16 KiB and accepted values are validated in the client and server.
Banner and decoration images are shared separately. The artist guide includes
two bundled example looks with artwork and portable name/plate designs. There
is no public design gallery, marketplace, image bundle, painting tool or animation
timeline in this candidate.

Profile text and design saves wait for a correlated server receipt before
showing success. Disconnection, rejection and unknown timeout outcomes are
visible. Bio, status and media fields can be explicitly cleared. Profile media
patches preserve the existing layout container and old typography/preset values.
The profile update is broadcast to other connected viewers after saving; the
request correlation identifier is private to the requester.

The design remains JSON inside the existing username-font storage field, and
profile media remains inside the existing layout JSON container. This work does
not change a Postcard durable record layout. User and layout writes are separate
commands; a later failure is reported, rather than claiming an atomic save.

## Artist export contract

| Asset | Recommended canvas | Export accepted by the editor | Limit |
| --- | --- | --- | --- |
| Banner | 1200 × 400, 3:1 | PNG, JPEG, GIF, WebP | 10 MiB |
| Avatar decoration | 512 × 512, transparent center | PNG, GIF, WebP | 10 MiB |
| Avatar picture | Square image | Existing avatar uploader | 5 MiB |
| Name/plate design | No bitmap canvas | Wabi design JSON, version 1 | 16 KiB |

Pixel dimensions are recommendations, not upload requirements. Profile and
editor banners use centered 3:1 cover scaling; compact sidebar artwork can crop
more tightly. The guides mark the avatar overlap, edge margins and circular
small-avatar safe area. Animated WebP and GIF preserve their original image
bytes. APNG playback remains browser-dependent. Profile media uploads sniff
the image signature, bound streamed size and use a matching stored extension.

## Viewer controls

Appearance has one **Show profiles plainly** switch, plus separate controls for
styled names, plates, banners/decorations and animation. The profile studio also
links these shared controls. They belong to the viewer's device, preserve the
individual choices when plain mode is toggled, and react immediately in mounted
messages, People, sidebar cards and profile popouts. Friends and DM directories
use the same renderer when current-server profile data is available. A friend
summary without that data stays plain; the client does not borrow appearance
from another Authority.

The person's avatar and readable identity remain visible. Disabling animation,
app reduced motion or OS reduced motion displays one decoded image frame in a
canvas and stops name shimmer. CSS alone cannot pause GIF/WebP. The selected
still frame is not guaranteed to be identical across browsers. Artist draft
previews show the draft even when the viewer hides published cosmetics, while
still respecting motion preferences.

## Profile pages

A member can turn the full profile into a page of their own. It has:

- **A look:** any of Wabi's themes, worn by the profile alone. Its scenery fills the window, its moving background
  moves, and its title face, corners and buttons come along. The visitor's own theme stays on the rest of the app.
  Without a look the profile wears what the visitor wears.
- **A frame** around the portrait (ring, Polaroid, tape, stamp, petals), a tagline, pronouns, and up
  to eight emoji as stickers.
- **Up to twelve blocks** in a wide and a narrow column: About me, Lately, Top 8, Favorite games, Badges, How I play,
  Pictures, Links, Quote, Hit me up. Each takes a title of its own. On a phone and in the side panel they stand in one column,
  in the order their owner chose. How I play and Hit me up start empty, with a box to write in. The suggestions under
  it are faint until somebody picks one, and only picked ones show on the page.

Six pages to start from set a look, a frame, stickers and empty blocks. Editing is in place, with a preview, and nothing
is published before **Save page**. The small card wears the look, frame and pronouns too, and leads to the page.

**What a page cannot do.** It is a closed list of ids, short text, links and pictures. There is no HTML, CSS or script,
no music that starts by itself, and no picture from another server, because whoever serves a picture learns who looked.
Game covers and achievement pictures come from this Wabi server.
A link shows its real host next to its label. Text sits on cards whose contrast `looks.test.ts` checks for every look.

**What a page never says.** Lately is typed by hand; Wabi does not fill it in from what somebody does. There is no
"last seen", no visitor list or counter, and nobody is told who looked.

### Games and Steam on a page

**Picking games.** The Favorite games block is filled right where it stands while the page is edited: type a name, click
the game, move it, write a note, take it off. The games are the ones that somebody marked for server members on their
game board, and they stand in the board's order. **Save page** saves the board first and then the page. When the board
was changed somewhere else in the meantime, the picks are laid over the newer one, and a private game stays private.

**Finding a game.** The Wabi server looks the name up in Steam's store. That needs no Steam account and no key. Steam
sees the server's address and the words, not who typed them. A game that Steam does not have can be added by its name
and gets a drawn cover. Games that Steam lists as adult for sexual content are not offered. The switch is **Game search
and covers** under Settings › Add-ons, on by default; `WABI_GAME_SEARCH_ENABLED=0` turns it off on the server machine.

**Covers.** The server fetches a cover once, keeps it in `<data>/game-art` (256 MB at most, oldest out first;
the folder can be deleted at any time) and sends it from there. It fetches one only for somebody who was just offered that game or has it on their
own board or page. Everybody else gets the kept one, or a drawn one. So opening a profile never asks Steam anything.

**With Steam connected** (the Steam add-on, a key on the server and a linked account), the editor suggests the games
that the person plays the most and shows them the hours. Only they get that list. Hours are not saved and not sent to
anybody else.

**Badges.** This block shows the badges that this server's staff gave the person, and up to twelve Steam achievements
that they picked themselves. The server asks Steam whether the person has unlocked an achievement and signs the answer
for that account, so the page takes no achievement that somebody made up. A picked one stays until its owner removes it.
The server does not check it again. Steam's own profile badges are not in it: Steam sends them without names or pictures.

Never stored or shown: friends, what somebody is playing now, when they last played. The Steam profile link appears
when its owner switched it on.

"You both have 3 games" is worked out in the visitor's browser from their own board and is shown to nobody else. Games
marked **Others can join** say LFG and have a **Join** button: it opens the direct chat with "Harbor Lights? I'm in."
typed in, and the visitor sends it or not.

A server from before this work does not know the Badges block. If one is put back, it keeps a page that has the block
and does not show it.

### Where it is kept, and who can take it down

The page is one JSON record (at most 16 KiB) in the account's layout record under `profile_media.page`; no Postcard
record changes. Pictures in it count as in use, and the page goes with the account. It is saved through `update-profile`
(`profilePage`), checked in `core/crates/wabi-server/src/api/profile_page.rs`, and refused when it was changed somewhere
else in the meantime. `GET /api/user/profile/{id}/page` returns it to signed-in people; a guest gets it only of people
they share a room with. The member list carries a hint (version, look, frame, pronouns), so a page is loaded only when
somebody opens it. Guests cannot have a page.

Staff who outrank a member can remove the page from the profile's ⋯ menu; the member can make a new one.

Known limit: the layout record has no version of its own. A page saved in the same moment as another change to that
account's layout can be overwritten by it.

### For the visitor

**Plain view** on a page drops look, frame, stickers and banner and keeps the words. It starts that way for somebody
who uses the High Contrast theme. The switches under Viewer controls apply as well: hidden decorations leave a page
plain, and without animation its background stands still. Forced colors and "less transparency" get solid cards.

## Profile cards

Compact cards and full profiles use the same name and media rendering. Full
profiles are wider centered dialogs with bounded scrolling, a visible close
control, Escape dismissal and a keyboard focus loop. They open at the top and
are available for your own profile as well as another member's profile. Editing
your profile is a separate action. The full card shows community role and a join
date when one is available; it does not show internal user IDs as profile content.

**Keep in side panel** opens that complete profile in the existing optional dock
alongside the conversation. Its registered Profile destination uses the shared
pin, stub, resizing and mobile presentation. **View Full Profile** opens the
larger dialog from the dock; closing it or choosing **Return to side panel**
restores the dock. A docked profile stays live through reconnects using the
account identity and clears on server/account/logout changes. Personal-note
drafts remain independent between the popout and dock. Targets stay in session
memory; they are not a cross-server profile directory or a persisted public link.

Presence and optional status text are distinct from the biography. Links parsed
from the bio are labeled **Links from bio**, without implying verified account
connections. **Copy handle** describes the existing copy action accurately and
shows clipboard failures.

## Emoji and reaction fixes in this candidate

- A server emoji snapshot replaces the previous custom catalog, including an
  empty snapshot, while retaining bundled emoji. Relative asset URLs resolve
  against the active Authority.
- New emoji/sticker uploads validate bounded metadata and actual image headers,
  with a 2 MiB asset limit and a bounded multipart request. Existing shortcodes
  return a conflict instead of silently replacing another asset. Concurrent
  creation of the same shortcode publishes one asset.
- Upload errors are shown in settings, and failed bulk items remain available
  to retry. An empty quick-reaction selection hides that strip.
- Reaction selection and tooltips use known user identities; an unknown reactor
  is not presented as the current viewer.

These fixes do not add a super-reaction renderer or a new reaction event model.
The existing server emoji upload path permits registered members to create new
shortcodes; this work does not redesign server asset moderation or replacement.

## Showcase gaps and competitor comparison

Current Discord features extend beyond fancy names and profile banners. Keep
these distinctions clear when planning a showcase:

| Feature | Wabi candidate / remaining work |
| --- | --- |
| Editable names and plates | Candidate implemented, with portable files and viewer controls |
| Animated banners and avatar decorations | Upload/display implemented; artist templates and downloadable examples documented |
| Large profile cards and complete profile side panel | Candidate implemented; live multi-account and native acceptance remain open |
| Super reactions | Not implemented; an animated reaction effect is more than a server emoji |
| Emoji confetti | Separate effect, not implemented |
| Profile-wide effects and profile frames | Implemented; device checks open. A profile wears any theme with its moving background, and one of five frames |
| Dedicated links and profile widgets | Implemented; device checks open. Links with their real host, games, lists, pictures and more, all filled in by hand |
| Verified connections | Not implemented. A Steam profile link is shown when its owner switches it on; no other service is connected |
| Server-specific profile variants | Every Wabi server already has its own account and profile; nothing is shared between them |
| Custom typing effects | Optional later work, not part of this 1.0 profile pass |

Discord already offers a viewer switch for display-name styles. Its nameplate
FAQ says plates cannot currently be disabled, though reduced motion is
available. The accurate showcase claim is free editable designs, portable
sharing and a consistent viewer opt-out across names, plates and artwork.
Sources: [Display Name Styles](https://support.discord.com/hc/en-us/articles/33833879643927-Discord-Display-Name-Styles-FAQ)
and [Nameplates](https://support.discord.com/hc/en-us/articles/30408457944215-Nameplates-FAQ).

Discord's [Super Reactions](https://support.discord.com/hc/en-us/articles/12102061808663-Reactions-and-Super-Reactions-FAQ)
animate the selected reaction. [Emoji Confetti](https://support.discord.com/hc/en-us/articles/29133681590679-Emoji-Confetti-FAQ)
is a separate experimental message-hover effect. Its
[Shop](https://support.discord.com/hc/en-us/articles/17162747936663-Shop-FAQ) also
lists profile effects and frames; [Profile Widgets](https://support.discord.com/hc/en-us/articles/35344672307607-Profile-Widgets-FAQ)
and [Custom Typing Indicators](https://support.discord.com/hc/en-us/articles/42962943077271-Custom-Typing-Indicator-FAQ)
are additional surfaces. These references were checked on 2026-09-28; they are
not Wabi feature claims.

## Validation boundary

Focused frontend tests cover design validation/round trips, correlated save
success/failure/timeout cleanup, catalog replacement, reaction identity and
upload error handling. The side-panel controller tests cover live/reconnected
identity, malformed account IDs, server/account/logout clearing, independent
note drafts and existing pin/stub behavior. Bundled design downloads import the
same values shown in the example gallery. A focused run of these profile and
stub suites passes 44 top-level tests. Isolated viewer tests cover master/granular choices,
legacy migration, app/OS reduced motion, device persistence and storage changes.
Rust protocol tests cover the bounded wire design; five profile integration cases
cover durable replay, clears, failure/rejection, owner receipt/observer broadcast
and renamed display names after reconnect. Three emoji API contract tests pass.
The final static frontend build passes, and Svelte check reports **0 errors and
90 existing warnings**. Scoped whitespace checks pass. No production release
binary, deployment or release tag was produced by this task.

Real in-app browser acceptance used an explicitly enabled local mock transport
and a disposable preview identity. It covered creation and save feedback,
consistent mounted nameplates, immediate plain mode, still-image canvas
rendering, and desktop/phone profile layouts. Additional checks at 1280 × 720
and 390 × 844 cover the complete profile dock, expanding/returning to the large
card, editing from the large card with focus in Settings, downloaded-art gallery,
animation playback and loading an example as an unpublished editor draft.
It is not a two-account live
Authority, mobile-device or native-webview acceptance claim. Production upload
and cross-viewer persistence are covered separately by the focused backend
contracts; a live showcase rehearsal remains necessary before release.

### Checked, 27 December 2026

- `cargo test -p wabi-server` on the branch: 2518 pass, 3 fail, 17 ignored. The three failures wait or measure time
  (two about bot credentials, one about password guessing), the machine was busy, and each passed when run again; the
  password one failed once more before it did. `profile_page_contract` passes.
- Type check without errors; 4898 frontend tests pass, 3 are skipped. First load: 364 of 430 kB, 619 of 720 kB after
  signing in.
- `scripts/profile-page-browser-smoke.mjs` runs two accounts against a real empty server in Chromium: build and save a
  page with an uploaded picture, visit it, press Join and find the message typed in and not sent, save from two devices
  at once, staff removal, start again, take the page down. `profile-popout`, `profile-notes` and `dm-friends` still pass.
- Looked at in Chromium and Firefox on Linux, phone width included.

Not checked: Safari, real phones, the desktop app, and the Spanish and Thai words by a native reader.
