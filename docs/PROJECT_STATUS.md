# Wabi Project Status

**Updated:** 2027-01-02

**Purpose:** what is there, what is experimental and what Wabi does not claim. For operators, contributors, reviewers and AI agents.

This page wins over dated plans and old pull request texts. The source wins over this page.

## In short (2 January 2027)

Wabi is in **alpha**. "Works" means built, tested and in the version that runs on the owner's server. It does not mean that people have tried it on every kind of device.

| Part | State |
| --- | --- |
| One server with one SQLite database inside, in Docker or as one program | Works. The database is new since 2 January 2027 |
| Rooms, private chats, groups, replies, reactions, roles, guests, moderation | Works |
| Forum, wiki, gallery, albums, notes, planner, Reader (EPUB and PDF too) | Works |
| Meetings in a room | New since 2 January 2027. Not tried with a real phone and its calendar |
| Project boards with table, timeline and calendar, decisions, reviews, automations | Works |
| Whiteboards, flow maps | Works. Not tried with a real pen |
| Maps, 3D viewer, CAD drawings to look at and mark up | Works. Not a CAD editor |
| Shaders in rooms and galleries | Works. Not tried with a real graphics card |
| Voice, video, screen sharing | Works in the browser. In the Linux app everything goes over the server; camera and screen sharing were repaired for it, but nobody has tried them in the finished app. |
| Encryption of new private chats and groups | Experimental: built and tested, not checked by anybody independent. See [what that means](ENCRYPTION_STATUS.md) |
| Documents, Sheets, Present | Preview. Sheets got most of the work lately: it follows Excel's rules, keeps charts, prints, and opens and saves Excel files |
| Desktop app for Linux and Windows, with a place of your own in it | Test builds after most merges into `main`. The Windows app has been tried on Windows 11 by one person ([#575](https://github.com/AzureFoxStudios/wabi/pull/575)); a place of your own on a real Windows PC has not |
| Mac app | Test build, sometimes older than the others, nobody has tried it |
| Android app | Test build |
| iPhone | No app. Wabi on the home screen, from Safari |
| Terminal client | Works, from source. Cannot open encrypted chats |
| Bringing your own AI, your own computer for it, T3 Code | Works, off until the owner allows it |
| Private access without an open port (Tailcat) | Optional, desktop app only |
| Extra computers for calls, file delivery or as an entrance (Media Node, booster, Anchor) | Experimental or optional, each with its own page |
| A second server that takes over | Not there. Backups instead |
| Installing add-ons made by others | Not there. The server has no loader for them; add-ons that come with Wabi can be switched on |

## What runs where (2 January 2027)

- **Live on the owner's server:** `11e941ee2`, since 2 January 2027 at 15:48 UTC, 22:48 in Bangkok. The times of day further down are Bangkok time. `main` had only documents after it at the time.
- **Downloads:** the [`dev` release](https://github.com/AzureFoxStudios/wabi/releases/tag/dev) is built again after merges into `main`, which takes a while and sometimes fails. Look at the date of the file. What GitHub calls "Latest" is from January 2026. Don't take v0.8.0 either: its desktop app bans and deletes without waiting for the answer to "are you sure?". **Known trouble:** the Linux AppImage has no camera, plays no videos from an iPhone and other videos from phones without their sound; take the `.deb` or the `.rpm` where one of them fits.
- **Open pull requests are not in here.** What they bring gets written down after they are live.
- **Known trouble in calls:** a weak line leaves out pictures on purpose, and the app says so. The Linux app can't record calls, and on Linux Mint it can't share the screen. Some videos from phones play there only after installing the system's codecs. Use headphones with it, because it takes no echo out.
- **Not checked on the live version:** a real phone, Safari, the desktop app.
- **Before going back to an older version** read [BACKUP_AND_RECOVERY.md](deployment/BACKUP_AND_RECOVERY.md). From today's version back to `9edc9fe60` or `96c5dcbc4` only the program has to be swapped; these two show no [meetings](deployment/BACKUP_AND_RECOVERY.md#going-back-after-somebody-made-a-meeting) and keep them for the next update. **Further back that is not enough:** versions up to `73c750816` (Git tag `before-sqlite`) can't read the new database. Either the server writes the older files out first, with everything written since (`wabi-server --write-older-files`), or the old files are moved back and everything written since the move is lost. [Both ways, step by step](deployment/BACKUP_AND_RECOVERY.md#the-move-into-one-database). What follows is for going back even further. Pictures marked as spoilers have to be unmarked first. More than 16 listed roles stop an older server from starting. A version older than `ac2ee5006` brings deleted text back into the message file, one older than `554fcebe2` makes the account `hermes-bot` again, and one older than `b89b454d2` doesn't open shared spreadsheets with the newer functions, underlines, text colors or color rules until it is updated again. One older than `0d3ac281f` (1 January 2027) doesn't open shared spreadsheets with a chart, a time, a whole column like `A:A`, merged cells or number formats from an Excel file, and no shared file whose texts are longer than it allows; they open again after the next update, and nothing in them is lost. One older than `c46a88052` doesn't start after a hard stop when somebody has shared a file of about 3.7 MB or more. From `73c750816` back to `de5c88e53`, `f6d957fe1`, `b258d8b96`, `f5319e44a` or `2a728c081` only the program has to be swapped: what is stored stays readable for them. Don't go back to `14152a2ac`, large project boards stay empty there. A channel set to Read only for an AI stays read only for it, and only `0851db7d9` or a newer version can lift that.
- **What each update changed:** the [change notes](../changes/README.md), one folder for each update since 27 December 2026; those of the newest one can still lie in `changes/next/`. They are also in the app, under Settings › About › What's new.

## The last updates

- **New at the end of 2 January 2027** (pull request 647, which holds 635, 641, 642 and two branches without one):
  - **Meetings:** somebody says when, the others say Coming, Maybe or Can't, and everybody sees the time in their own clock. Ten minutes before, whoever said Coming or Maybe hears of it. "Hop in now" goes straight into a voice room. Whoever makes a meeting picks how long it is kept. Private chats and groups have none. [Meetings in a room](features/MEETINGS.md).
  - **Lore:** deleting, locking, branching and merging wait up to two minutes for their turn while somebody else's big change runs. Before, Wabi gave up after 15 seconds, and the change came later all the same.
  - **Setting up a new server:** its first page comes after about 65 seconds on a made-up line like one bar of signal instead of 80, and Copy works on a server at home without https.
  - **For hosts:** an AI that is connected to the whole server and listens costs much less processor time. The server itself now tells browsers that no other site may show Wabi inside a frame; before, only the Caddy files did. Whoever shows their Wabi inside another page on purpose, a dashboard for example, can't do that any more.
  - **Not tried with any of it:** a real phone and its calendar, a push on a sleeping phone, Safari, the desktop app. Nobody who grew up with Spanish or Thai has read the new words.
- **New in the evening of 2 January 2027** (pull request 643, which holds 631, 633, 637 to 640 and four branches without one):
  - **Joining on a weak signal:** the last messages and a field to write in come first, the rest of Wabi loads behind them.
  - **A lighter start:** what loads after the sign-in went from 715 to about 577 kB. The words of screens nobody has opened yet come later.
  - **Big projects:** the long texts of finished cards stay on the server until somebody opens, copies or searches them. With 342 cards on a made-up line like one bar of signal the board was there after 4 seconds instead of 55, and the very first time after 50 instead of 101. Two people can work on the same card at once.
  - **New servers set themselves up** with one small question per page, and nothing is made before the check at the end. They start with "People I invite"; before, anybody who had the address could join. Servers that are set up already stay as they are. House rules are a list now.
  - **Shaders:** Godot's 3D shaders play too, and every shader can lie on a ball, a plane, a cube or a model from the message, the room or the gallery. A visual shader from Godot (`.tres`) shows its whole graph, with the sliders in the boxes. A busy computer no longer makes a light shader count as too heavy. In encrypted private chats shaders stay downloads. So far they ran only on machines without a graphics card. [How it is built](architecture/SHADER_VIEWER.md).
  - **Encrypted private chats** (experimental): an account can have keys for eight devices. When all places are taken, the chat says so and leads to the list, where one can be removed.
  - **Repaired:** bookmarks on rooms stay (on the device), group names can have 100 characters in every script, a room keeps the place somebody was reading at, and "All servers" in the desktop menu opens visibly.
  - **For owners:** Admin › Overview says who changed a room's settings.
  - **Not tried with any of it:** a real phone, Safari, a real graphics card, a screen reader; the shaders also not in Firefox or the desktop app. Nobody who speaks Spanish or Thai has read the new words.
- **New early in the evening of 2 January 2027** (pull request 600): everything the server keeps in its database is in one SQLite file now, instead of an encrypted log and several files beside it.
  - **Faster and smaller:** with a hundred busy rooms the server took in 3,499 messages a second instead of 403, and with everybody in one room 389 instead of 245. It starts in about a tenth of a second, with about half the memory. While a hundred rooms are written in as fast as they go it needs more memory than before, 285 MB instead of 104. Measured with 101 made-up accounts, and the starts on a copy of a real server.
  - **Deleted messages** are gone from the database's own files within a few minutes. What was deleted before the update is still in the old files and in older backups. [How](PRIVACY_STANCE.md).
  - **A full disk** is named as such, and the server goes on by itself when there is room again.
  - **For hosts:** the first start moves the data over, once, and compares it. Don't stop it. The old files stay in `wabidb/before-sqlite` until the server has run on ten different days, longer when there is any doubt. Older backups work on the new version, new backups don't work on an older one. [The move](deployment/BACKUP_AND_RECOVERY.md#the-move-into-one-database).
  - **Not encrypted on the disk:** the database isn't. Before, the log was, but the messages lay beside it in the open. If the disk can be stolen, encrypt the disk.
  - **Not tried:** the move on a Mac, on Windows with real data, on a network disk, and with more than 530,000 messages.
- **Before that, newest first:** 2 January in the afternoon (pull request 636), at noon (628), in the morning (623), early (619, a repair of large answers that broke off) and in the night (618, limits for one account); 1 January in the evening (611) and in the morning (554, 555, 558, 560, 561, 563, 564, 571, 572, 578, 580, 581). What they brought is in the change notes, what each of them left untried mostly in its pull request.

## What works, and where it ends

**How it was tried.** Unless a line says otherwise: with automatic tests and in Chromium on Linux, with made-up accounts, at the size of a computer and of a phone. That is not a real phone, not Safari and not the finished desktop app. Nobody who grew up with Spanish or Thai has read those texts.

### Talking

- **Rooms:** a guest sees only people in rooms the guest has joined. Announcement channels: moderators and above post, members read and react. A room can be marked as a human space, which keeps AI accounts out; whoever runs the server still reads it. [Roles](architecture/ROLES.md), [security model](SECURITY-MODEL.md).
- **Private chats and groups:** they have no message search. A friendship counts on one server only. How long messages are kept: [message retention](features/MESSAGE_RETENTION.md).
- **Encryption of private chats:** experimental. New private chats and groups use it once everybody in them has a registered device; until then nothing goes out unless the sender confirms that the server can read it. Older chats switch over for new messages in the same way, unless somebody chose that the server may read them; what was written before stays readable. In a browser it needs an `https` address, like calls and alerts. A private chat with your own AI is always readable for the server. [What it protects and what not](ENCRYPTION_STATUS.md).
- **Straight from device to device:** a file in a private chat, and a text chat while the server is down. Each shows the other person your IP address. Two real networks are untried. [How it works](features/DIRECT_BETWEEN_DEVICES.md).
- **Meetings in a room:** not in private chats and groups, and no AI can use them. [Meetings](features/MEETINGS.md).
- **Activity and notifications:** Activity is no complete inbox for all your servers. Mentions send no push yet, and the Android app only reports something while it runs. [Notifications](features/NOTIFICATIONS.md).
- **Covers:** a spoiler cover on a picture is a cover, not a lock. Whoever may see the room can open the file.

### Calls

- **Between two people** the apps connect directly and fall back to the server; a setting picks only one of the ways. A direct call shows each app the other's network address; "Through this server only" prevents that, for calls between two. Group calls go over the server first and can fall back to direct connections with up to six people. Voice and cameras in voice rooms never connect directly; a shared screen there can. [How calls travel](architecture/CALLING_TRANSPORT_ARCHITECTURE.md).
- **On a weak line** the voice goes first. In a group with cameras on, a line that suddenly drops to one bar can still go silent for a minute or more. Measured with made-up lines and made-up cameras, never on a real phone line.
- **The Linux app** sends every call over the server, because its web engine has no WebRTC. A voice engine of its own with echo cancellation can be switched on (`WABI_NATIVE_VOICE=1`); nobody has listened to it.
- **Recording** stays on the device of whoever records, and everybody in the call sees who that is. [Call recording](features/CALL_RECORDING_PLAN.md).
- **LiveKit and call helper machines:** an experimental build option, off by default, never tried with a real LiveKit server. The server's note of which helper carries a private call closes by itself after about five minutes without anybody in the call; the helper isn't told, and no screen makes such a note today. [Media Node guide](deployment/SHARED_MEDIA_NODE_SETUP.md).

### Making things

- **Whiteboards:** 2 MB for one board, and undo only until the page is reloaded. Everything else: [whiteboards](features/WHITEBOARDS.md).
- **Flow maps** play in any channel and on whiteboards. A text map can't be put back on a board. [Flow maps](architecture/FLOW_MAPS.md).
- **Shaders:** not tried with a real graphics card. [Shaders](architecture/SHADER_VIEWER.md).
- **3D and CAD:** STEP, IGES, 3MF and DXF open to look at and mark up. DWG needs the program `dwg2dxf` on the server. Nothing can be modelled.
- **Map:** search, lists and distances. Adding a place is hidden, because no server could store one so far.
- **Documents, Sheets, Present:** preview. Sheets was compared with LibreOffice, never with Excel itself. [For hosts](operations/office-workspaces.md).
- **Lore projects** (files with all their versions) need the optional Lore program. [Lore](addons/lore.md).

### Projects, planning, AIs

- **Projects:** boards, wiki, calendar, decisions, reviews and automations. [Project workspace](features/PROJECT_WORKSPACE.md). The page **Assistant** is gone since 26 December 2026; the server's half is still there. The add-on AI Worker Connections is off by default. [Project Assistant](features/PROJECT_ASSISTANT.md), [Connections](features/PROJECT_CONNECTIONS.md).
- **AIs:** the owner lets them in. One that is invited for the whole server can post in every room at first, except human spaces and announcement channels, and the owner can take rooms away. Members can bring their own once the owner approves it. Codex and Claude have signed in for real. Chats of a real T3 Code inside Wabi are untried. [AI connections](features/AI_CONNECTIONS.md), [Project plugin](features/PROJECT_PLUGIN.md).
- **Planner and your own notes** are on your device only. There is no sync between devices, and they aren't encrypted there. **Shared notes** of a private chat or group are on the server and in its backups, and stay when the messages run out. [Planner](features/LOCAL_PLANNER.md), [notes](features/LOCAL_NOTES.md).

### People and looks

- **Profiles and themes:** games are found through Steam's store, in a way Valve doesn't document, so it can stop working without notice. Signing in with a real Steam account is untried. [Profiles](features/PROFILE_DESIGNS.md).
- **Bans** count on one server. A blocked IP address is a weak lock, because people share addresses. Joining with a checked e-mail address isn't there, and the server refuses that setting. [Moderation after a damaged file](deployment/MODERATION_POLICY_RECOVERY.md).
- **Files:** Upload URLs remain capability URLs: whoever has the address of a file can open it, until the owner asks for a sign-in under Admin › Storage. Even then nobody checks whether the person may enter the room. [Who can open an uploaded file](SECURITY-MODEL.md#who-can-open-an-uploaded-file).

### Running a server

- **A server of your own** from the desktop app, with Docker or as one program. A place of your own in the desktop app was tried on Linux; on Windows only by a machine at GitHub. The set-up without Cloudflare is untried with a real domain. [Self-hosting](deployment/SELF-HOST-GUIDE.md), [networking](NETWORKING.md).
- **Inviting somebody from another home** from the desktop app isn't finished: making a place doesn't make it reachable from outside, and an invitation doesn't set up private access. [Desktop hosting](deployment/DESKTOP_HOSTING.md).
- **Private access** (Tailcat) and **services for roles** are optional; printers, games and remote support aren't set up by themselves. [Private access](features/PRIVATE_ACCESS_GUIDE.md), [service access](features/SERVICE_ACCESS.md).
- **Payments** show how to pay somebody directly. Wabi moves no money and can't tell whether it arrived. No Stripe, no PayPal. [Payments](payments/DIRECT_TRANSFER_OPERATIONS.md).
- **Off by default:** the board game Go, for two people in a channel (`WABI_GAME_SYNC_ENABLED`, a game is gone after a restart), the field pilot with check-ins by hand (`WABI_FIELD_PILOT=1`, [what it keeps](deployment/BACKUP_AND_RECOVERY.md#field-pilot-sessions)) and [Translator Assist](addons/TRANSLATOR_ASSIST.md).

### More than one computer

- **One server holds the community.** When it is down, the community is down until it is back or somebody restores a backup. Nothing takes over by itself. The unfinished code for that was [taken out on 30 December 2026](NETWORKING.md#no-second-server).
- **Anchors** (entrances in other places) pass everything on to the one server. Tried with three computers in three networks with few messages, not under load. [Networking](NETWORKING.md#anchor--experimental), [file cache](deployment/REGIONAL_UPLOAD_CACHE.md), [list of entrances](deployment/COMMUNITY_ENTRY_POINTS.md).
- **Boosters:** members can help deliver files. Small files came slower that way. [Boosters](deployment/VOLUNTEER_BOOSTERS.md).
- **Backups:** make them with the server stopped; only those can be started again. An encrypted backup of a running server can be switched on, but no command makes a running server out of it yet, so it doesn't replace the other one. It refuses servers with Lore. [Backup and recovery](deployment/BACKUP_AND_RECOVERY.md), [live backup](deployment/LIVE_CHECKPOINT_ARCHIVE.md).
- **Moving a stopped server** to another computer by hand works and was tried between two networks. [The move](deployment/BACKUP_AND_RECOVERY.md#candidate-controlled-move-of-a-stopped-authority).
- **Which computer owns a room** is written down and checked at each change, but there is no second owner it could go to. [The design](architecture/GEOGRAPHIC_COMMUNITY_WEB.md), [what was tried](testing/ROOM_PLACEMENT_FOUNDATION_2026-09-28.md).

## Who has looked at the security

Only AI agents. **No human security review** has been done of any of it.

- In December 2026 they went through 528 ways into the server and asked of each who can get in who should not. What they found, what was repaired and what is still open: [the audit](audits/2026-12-authorization-adjudication.md), [the closing page](audits/2026-12-24-audit-closing.md), [the joined version](audits/2026-12-24-final-review.md) and [nine fresh readers](audits/2026-12-25-fresh-review.md).
- The rules that hold today are in the [security model](SECURITY-MODEL.md), who may do what in [roles](architecture/ROLES.md).

## Explicitly not claimed today

- Independently verified end-to-end encryption for DMs/private rooms.
- Operator-blind private content.
- Federation between independent Wabi servers.
- Global Wabi identities or a global username directory.
- Cross-server DMs implemented by servers talking to one another.
- Production active-active community state.
- Automatic backend failover / Authority election.
- Copying the database between computers, a standby or automatic take-over: not there any more.
- A full CAD editor, parametric modeler, or authoritative DWG solid-model renderer.
- Installing plugins made by others: the server has no loader for them.
- A production-certified native mobile release.
- A built-in music streaming/catalog service. Music integration remains a rights/legal/product decision rather than something to bolt on casually.

## Product boundary

Wabi is a **self-hosted communication and collaborative-workspace application for small communities**.

The intended model is:

- one community runs one canonical **Authority** server;
- the Authority owns that community's accounts, permissions, content, and durable state;
- one Wabi client may save and switch among multiple independent Authorities;
- those independent servers do **not** federate, share identities, or synchronize community state;
- optional helpers may improve media, ingress, private reachability, or other scoped functions without becoming additional state authorities.

Wabi is not trying to become a centralized hosted social network, a Matrix/ActivityPub-style federation protocol, or a distributed active-active database product.

## Privacy boundary

Wabi is privacy-oriented through self-hosting and minimized central dependence, but **self-hosted does not mean zero-trust**.

- The server operator controls the instance and can access server-readable content.
- New DMs/groups begin encryption-pending and may move to experimental encrypted text after participant devices are ready. Updated clients also upgrade future messages in older readable rooms when all devices are ready, unless server-readable mode was explicitly selected; historical plaintext remains readable. Explicit server-readable fallback needs each sender's confirmation; for a member's private chat with their own AI that is the Allow page. First-seen device keys come from the Authority, and the full client/protocol has not been independently verified.
- Retention and confidentiality are separate. `live` means not retained and is not private: the server can read a message while it exists. Timed retention takes a message's text out of the database when its time is over; backups that were made before still hold it.
- Client-local preferences/effects/queues remain a different trust boundary from server state.
- Optional reverse proxies, tunnels, DERP relays, media services, external tools, and plugins add their own operators/software to the trust chain.
- Translator Assist does not use the Authority as a translation relay. A remote self-hosted translator is nevertheless another plaintext recipient for any text the user asks it to translate; localhost translation keeps that additional processing on the user's device.

See `PRIVACY_STANCE.md` and `SECURITY-MODEL.md` for detail.

## Release-readiness gates that matter most

The next meaningful confidence gains are not more feature-count checkboxes. They are proof that the existing product behaves correctly under failure and real use:

1. **WabiDB recovery** — keep the restart, power-cut and move tests green on the release candidate. The September 15 audit did not reproduce the previously unspecified regression; a real candidate backup/restore drill remains a separate gate.
2. **Backup/restore drill** — take a real stopped-server backup, restore it to a clean host, prove accounts/content/readiness, and document the exact supported compatibility boundary.
3. **Physical call matrix** — two real clients across representative networks, including reconnect, screenshare, audio routing, and optional TURN/SFU paths.
4. **Authorization audit** — continue endpoint/socket/admin permission review and preserve deny-by-default behavior for private resources.
5. **Desktop release checks** — platform packaging, upgrades, permissions, and sidecars on supported OSes.
6. **Mobile acceptance** — native build → emulator/device → network/media/background behavior before claiming mobile release readiness.
7. **Add-ons made by others** — decide how they run and what they may do before anything loads them.
8. **Several computers, later** — Anchor realtime behavior measured across real sites, and a tested runbook for moving a server by hand.

## Keeping this page short

- **Available:** part of Wabi, and it runs. **Optional:** needs a setting or another program first. **Experimental:** the code is there, but it isn't finished or not checked enough. **Planned:** not there; don't write about it as if it were.
- When something crosses one of these lines, change this page, the root `README.md` and the page of that part in the same change.
- **One line here, the rest on the page of that part.** A line says what works, where it ends and where to read on. Test runs, numbers and the story of how it was built go into the pull request or into `docs/testing/`.
- After an update: the live line, the line on going back, and a block under "The last updates". Three blocks stay, the oldest becomes part of the last line there.

**The long version,** with the story of every part from September 2026 to 2 January 2027, is [this page as it was before it was shortened](https://github.com/AzureFoxStudios/wabi/blob/9b6172bb9f84de6caa517a18c30f81bf081d337b/docs/PROJECT_STATUS.md). It also links the plans and test records of its time; they are still in [plans/](plans/) and [testing/](testing/).
