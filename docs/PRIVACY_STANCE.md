# Wabi Privacy and Operator Responsibility

**Status:** current product/privacy boundary  
**Updated:** 2026-12-31
**Not legal advice.** Laws and operator obligations vary by jurisdiction.

Wabi's privacy model starts with **self-hosting and explicit trust boundaries**, not with the claim that the server cannot see anything.

A Wabi community chooses its own server and operator instead of being required to put community data into a central Wabi service. That is meaningful privacy and autonomy — but the operator is still part of the trust model.

## The short version

- Wabi does not require a central Wabi account or global identity service.
- Independent Wabi servers do not federate or share account databases.
- The server operator controls the instance and its durable data.
- New DMs/groups start **encryption-pending**, then can use experimental encrypted text after participant device keys are ready. Server-readable fallback requires each sender's explicit choice; earlier rooms keep their previous policy.
- This flow is **not independently verified E2EE or an operator-blind guarantee**.
- Retention and confidentiality are separate. “Deleted later” or “not written to disk” does not mean “hidden from the server.”
- Optional proxies, tunnels, DERP relays, media services, external tools, and plugins add their own trust boundaries.

## Self-hosting changes who is trusted

When you run a Wabi server, you are operating a community service for the people who use it. There is no upstream Wabi Trust & Safety team moderating your instance, recovering your data, or making local legal/compliance choices for you.

That means operators should:

- choose owners/admins/moderators carefully;
- protect server secrets and backups;
- understand which optional providers can observe traffic or metadata;
- keep software updated and review plugins before enabling them;
- define retention/moderation rules appropriate for the community;
- understand any legal obligations that apply where they operate.

Wabi should provide useful moderation, reporting, audit, export, and recovery tools without pretending the software author operates the community.

## Confidentiality and retention are different axes

| Space / state | Confidentiality today | Retention |
|---|---|---|
| Live/ephemeral public chat | Server-readable while live | Not durably retained by that mode |
| Timed public chat | Server-readable | Deleted from the database when the time is over; backups made before keep it |
| Forever/archived public chat | Server-readable | Kept until somebody deletes it; backups made before keep it |
| New DM or group | Encryption-pending blocks plaintext, then experimental encrypted text after participant devices are ready; each sender may explicitly choose server-readable fallback | Policy/implementation dependent |
| Earlier DM or group | Keeps its previous policy, including server-readable mode unless experimental encryption was already enabled | Policy/implementation dependent |
| Call between two people | Experimental encryption from device to device. Where one of the two has an older app, or a device that can keep no key, the call is server-readable and says so | Not kept, unless one of them records it; the other one sees that |
| Call of a group | Experimental encryption from device to device, as long as every device in it can encrypt. A call that began with an older app in it, or that LiveKit carries, is server-readable and says so | Not kept, unless somebody records it; the others see that |
| Voice room | Experimental encryption from device to device while everybody in it can encrypt; otherwise, and over LiveKit, server-readable. The room says which | Not kept, unless somebody records it; the others see that |
| Presence/typing/transient call state | Server/runtime-visible | Intended to be transient |
| Client-local preferences/effects | Device-local unless a feature explicitly syncs them | Local lifecycle |

A memory-only message can still be read by the server process while it exists. Call it **ephemeral/not retained**, not “private from the operator.”

**A delete takes the text out of the database** (since January 2027; before that every message stayed in an encrypted log for good). The row of a deleted message is written over by one without text, together with the older texts of an edited one, and the freed bytes are filled with zeros. When SQLite moves rows inside its file, it leaves old copies of them behind; the server looks for those a minute after a delete and fills them with zeros too. So the text is in none of its files after a few minutes. A timer that runs out does the same. What stays is that a message with this number was there, who wrote it and when. What a delete does not reach: backups and copies made before, the older files that a server keeps until it has run on ten different days since its move into one database, and until somebody deletes them when something may have been missing at the move (`wabidb/before-sqlite`), what the disk itself keeps for a while, and what is on other people's devices ([what a delete does](architecture/PERSISTENCE_MODEL.md#5-what-a-delete-does)). Files, evidence in a report and exported copies have rules of their own. Wiki pages, forum posts, albums and works in a gallery that somebody removed are only hidden: their text is still in the database.

**The database is not encrypted on the disk.** Whoever has the disk or a backup can read everything that the server can read. Encrypt the disk if it can be stolen. Until December 2026 the log was encrypted, with a key that lay beside it, and the messages stood readable in another file, so this protected nobody. Only the `live` mode never writes a message, and that means not kept, not secret. See [message retention](features/MESSAGE_RETENTION.md).

The upload registry also stores filenames revoked from the `/uploads/` capability URL path. A malformed registry blocks startup rather than forgetting those revocations, and the server reports a revocation only after its registry update is saved. A missing registry blocks Authority startup when the uploads directory is nonempty; an empty fresh installation can still start. This is an access denial, not erasure of file bytes or cached copies. In `main` since 24 December 2026 (built 23 December 2026) deleting a message closes the files its author uploaded with it in the same way, if nothing else uses them, and the owner can require a sign-in or a signed link that runs out for every file. The longest life of a link is the owner's choice too: 1 to 168 hours, 12 unless changed, a guest's 24 at most, and each link lasts at least half of it. A signed link works for whoever holds it, and room membership is not checked ([details](SECURITY-MODEL.md#who-can-open-an-uploaded-file)). Restore `upload_registry.json` with the matching upload tree; do not delete or replace a damaged registry to resume service. See the [local persistence check](testing/UPLOAD_REVOCATION_RECOVERY_2026-09-27.md).

Experimental encryption leaves some things visible to whoever runs the server: who is in a conversation, when messages are sent, and sizes. With small previews of photos (in `main` since 28 December 2026) also which files are photos and how large each preview is. The app says this before such a photo is sent and in the panel behind the privacy label.

Photos and films lose the place they were taken before they leave the device, in every conversation, room, gallery, board and profile (`frontend/src/lib/privacy/photoPlace.ts`; on by default, one switch per device in Settings, Privacy & security). The place is overwritten in the file, together with serial numbers, the owner's name in the camera and the maker's private notes where these formats have a field for them; the picture is not saved anew. Raw photos keep the maker's notes, because converters need them, so a serial number can still be in there. Content credentials (C2PA) no longer hold once a place was taken out; a signed picture without one is not touched. It covers JPEG, PNG, WebP, GIF, HEIC, AVIF, TIFF and the raw formats built on it, Fuji's RAF, MP4, MOV and 3GP. It does not read Matroska/WebM, AVI, AVCHD, CR3, PDF or what some dashcams hide between the pieces of a film, does not cover the terminal client or files sent by a program through the API, and cannot hide what is to be seen in the picture. Files, Lore and the journal on the device keep a file byte by byte. What was sent before still has its place.

Only a correctly implemented end-to-end encrypted path can remove the server operator from the content-confidentiality boundary.

## Experimental encryption is not a verified E2EE guarantee

Wabi contains encryption/security design work, but the current DM/private-room send path is not an independently verified E2EE system.

Before Wabi can claim operator-blind private messaging, tests must cover at least:

1. plaintext is never accepted/stored as the private-message payload;
2. server data plus server-held keys cannot decrypt message content;
3. attachments are encrypted end to end as well as message text;
4. device/key changes produce a visible security event;
5. multi-device and recovery behavior does not quietly escrow private keys to the server;
6. plaintext does not leak into logs, traces, errors, search indexes, previews, moderation hooks, or backups;
7. downgrade to plaintext cannot happen silently;
8. retention/deletion semantics are defined for ciphertext, keys, attachments, indexes, and backups.

Until that entire path is independently verified, docs and UI must identify
unencrypted rooms as **server-readable** and encrypted rooms as
**experimental**, without claiming verified protection from an operator.

### New-room experimental behavior and limits

The server records a pending-encryption policy in
`e2ee_state.json` before a new DM or group is created. A message in that room
cannot be stored as plaintext while pending. When every participant has opened
an updated Wabi client and registered a device, a participant client can wrap
the room key to those devices and enable encrypted messages. Text then uses the
experimental client-side encryption path. Attachment encryption code exists,
but its complete upload/download path still needs separate acceptance. If a member
has no device, the composer explains the wait and offers an explicit
server-readable choice. That choice pauses automatic enablement; **each sender**
must confirm server-readable mode before their own plaintext sends are
accepted. A room that becomes encrypted cannot be downgraded. Existing rooms
without a new-room policy keep their earlier server-readable behavior until a
participant manually enables experimental encryption.

The Authority supplies first-seen device public keys. Automatic setup trusts
those keys before users verify fingerprints out of band, so a malicious
Authority can substitute device identities during setup. The browser also
receives the app code from the Authority and stores its private key and local
wrapping secret in browser storage; clearing that storage can make older
ciphertext unreadable on that device. This flow is **not an independently
verified operator-blind confidentiality guarantee**. It needs a protocol,
client-integrity, key-verification, recovery, attachment and multi-device
review before that claim changes.

The new-room policy is a JSON sidecar addition, so its state must be backed up
with `e2ee_state.json`. Rolling back to an older Authority binary that ignores
this policy can accept plaintext in a room that was pending encryption. Use a
matching stopped-instance backup for rollback. Do not delete the registry to
clear a problem; damaged registry state blocks sends and key changes.

### Client-side handling of decrypted content

The browser decrypts an experimental-encryption message into an ordinary message object. The web
client (`frontend/src/lib/privacy/contentEgress.ts`) treats content as kept on the device when the
message is one this client itself decrypted, failed to decrypt or sent with experimental
encryption (a marker set locally; message fields from the server are not trusted for this), or
when it is in a DM or group whose encryption is enabled, pending, or not yet known. For kept
content the web client enforces, and tests in a real browser (`frontend/scripts/kept-content-browser-smoke.mjs`):

- no server link previews (`/api/url-preview`, `/api/image-proxy`);
- images and Spotify or watch-queue players hosted elsewhere load only after the member clicks
  "Load from <host>", which names every host the click contacts. Images written into the message
  text become links. Whether a URL is "elsewhere" comes from parsing it; attachment URLs are built
  by one function, and the gate decides on exactly the URL that is rendered. A URL on this server
  under `/api/` counts as elsewhere, because those endpoints fetch on the caller's behalf;
- audio, video and 3D models are not played or loaded inline from any URL, this server's
  included: a file on the server can be a playlist or model that pulls from other hosts. They are
  shown as links. The Reader does the same for kept long messages;
- no auto-translation; manual translation asks once per conversation per session before sending
  text to the configured service;
- album, Lore, Blender-import and forward actions are off, because those features are
  server-readable;
- albums are the one of those that a conversation's members can open together: each member
  agrees for themselves that album names, captions and files are stored server-readable, albums
  open while every current member has agreed, and any member can withdraw. The server enforces
  it on each album write and records only who agreed. Messages are not affected; a file added from
  an encrypted message is decrypted on the device and uploaded as a separate copy;
- "Add to gallery" is off for the same reason, unless the person turns on "Add to gallery from
  private conversations" (Settings, Privacy & security; this device only, off by default). With it
  on, the media is decrypted on the device and uploaded to the chosen gallery as a new,
  server-readable copy; the picker says so each time. The setting unlocks that one action only;
- reporting discloses the message's decrypted text to the server's moderators only after the
  reporter ticks an explicit disclosure box.

Explanations name the actual reason (experimental encryption, which is not independently
verified; pending; still checking; or the server did not answer). A DM this device has seen before
uses its last stored status while the server is asked again.

Still not covered: custom emoji and emotes served by this Wabi server render as before; a long
message opened in the Reader stays in this device's local storage; the YouTube watch-queue embed,
which only exists in shared channels, loads YouTube's player script as before. In the embedded
build the app page is served with `Referrer-Policy: no-referrer`, so media requests carry no
referrer; a development server or another host of the frontend may use the browser default.
Defence in depth that needs the server (a `media-src` Content Security Policy, refusing HLS
playlist bodies at `/uploads`) is future work.

These are client behaviors in this web client; they do not change the experimental status above,
and a modified client is not bound by them.

### Experimental registry and recovery boundary

The current release path retains the existing encrypted-envelope and attachment mechanisms; it does not convert existing ciphertext to plaintext. A room's registry flag reports `experimental_e2ee`, not verified operator-blind confidentiality. The separate DM “Sealed / Private / Open” menu was a device-local label with no connection to message encryption and is no longer presented as a security control. Existing stored preferences are left untouched.

Unreadable, malformed or incomplete `e2ee_state.json` now blocks registry changes, enabled-room privacy lookup and every message in a private chat rather than treating damaged state as an empty registry. The file remains intact for recovery. Restore it with the matching stopped Authority backup; do not delete it to clear the error. An absent registry still represents a fresh installation, so deleting the file cannot be distinguished from never having enabled encryption. This check does not prove resilience to a malicious operator, rollback to an older valid registry, or the full E2EE acceptance checklist above.

## Independent servers, not federation

A Wabi client can save and switch among multiple Wabi servers. Each server has its own accounts, roles, data, operator, and security policy.

There is no global username registry and no server-to-server identity graph. Two accounts with the same handle on two servers are unrelated unless the user/client deliberately presents them together.

Any future cross-server friend convenience should remain client-owned/non-federated unless Wabi intentionally adopts a new protocol and threat model.

## Optional infrastructure changes the trust chain

### Reverse proxies and tunnels

A reverse proxy, VPS, or Cloudflare Tunnel can hide the origin or simplify HTTPS. It does not create E2EE. Depending on configuration/provider, it may observe connection metadata or terminate TLS.

### Tailcat / DERP

Private-access transport solves reachability. It does not grant Wabi membership and it does not make current DMs operator-blind. Public DERP relays are an additional infrastructure provider; operators can choose self-hosted relay infrastructure when that matters.

### TURN / SFU / media helpers

TURN, LiveKit/SFU, SRT gateway, and other media helpers handle some portion of media transport when enabled. Their deployment/operator becomes part of that transport's trust/metadata boundary.

### External integrations

Lore, optional CAD conversion helpers, future game/service integrations, and similar features should be treated as separate tools with their own permissions and data flows. A feature being inside Wabi's UI does not erase the external system's trust boundary.

### Plugins

Today's server loads no plugins made by others. The add-ons that exist are part of Wabi; one that talks to an outside service adds that service to the people you trust.

## What a visitor can read before signing in

The community's name, tagline, icon, banner and colour are public, because the sign-in page shows them. So is the Reference Desk: its text, posters, help link and starting room can be read by anyone while nothing is saved. In `main` since 24 December 2026 (built 22 December 2026) the owner or an admin can switch that off in Admin › Branding; the server then sends the desk only to people signed in, guests included. An uploaded desk picture still opens for anyone who has its link.

## Local-first customization

Wabi deliberately keeps some customization device-local. Local visual effects, imported pointer textures/shaders, and similar preferences should not require uploading personal assets to the community server merely to customize one user's client.

Local does not automatically mean secret from the local machine user/OS; it means the feature does not need server persistence unless explicitly designed otherwise.

## Deployment trust boundary

For public deployments:

- expose Wabi through a properly configured TLS endpoint or encrypted private-access path;
- keep loopback/operator-recovery interfaces private;
- keep secrets/backups outside world-readable paths;
- use `/livez` for process liveness and `/readyz` for application readiness;
- treat plugins and optional helper services as additional attack surface.

See [NETWORKING.md](NETWORKING.md), [SECURITY-MODEL.md](SECURITY-MODEL.md), and [deployment/BACKUP_AND_RECOVERY.md](deployment/BACKUP_AND_RECOVERY.md).

## Moderation and abuse handling

Self-hosting does not mean “no rules.” Operators need tools to act on abuse in the spaces they control.

Product principles:

- user reporting and incident handling should be first-class;
- moderation should be attributable and auditable where practical;
- public/server-readable content can support operator moderation according to the server's policy;
- encrypted spaces must not quietly gain a server-side content classifier/backdoor;
- evidence preservation/export should be explicit rather than an invisible universal surveillance mode;
- already delivered content cannot be magically recalled from another user's device.

The current working-tree moderation candidate records case actions as limited metadata (actor, target, action, reason, time, outcome) without requiring a channel content log. A participant's explicit report saves the selected message as evidence, including a Live message while it is still available. Staff cannot reconstruct an expired Live message that nobody reported. Automated safety flags record a case reference and rule details without a second content snapshot, and private conversations are inspected only when the operator opted into server-readable private-content automation; staff who are not in such a chat are then not told which chat it was. The owner can clear preserved snapshots or choose a lifetime for snapshots in new reports; old backups and any content copied into staff comments remain separate. Opening a case does not freeze ordinary message deletion or extend a room's retention policy. These worktree changes are not a deployed privacy guarantee; see [project status](PROJECT_STATUS.md).

An ordinary channel's required staff or self-selected community role controls future discovery, reads, joins, and live delivery on that Authority. Tightening it cannot remove messages already delivered to a member's device, an export, or an earlier backup. Reception's separate personal room list is a display preference, not an access boundary.
Room names and descriptions linked to self-selected community roles are intentionally visible in Reception before a member chooses the role; channel content remains behind the Authority's access check.
The Authority stores each member's selected community role IDs to enforce access. Those choices are local to that server and are not shared with other Wabi servers.

## Data recovery is part of privacy

A privacy-respecting system that loses its encryption key or corrupts the only copy of community data is still a bad system.

Operators should take protected backups of `data/wabi-server/`, uploads, and externally managed secrets and periodically prove those backups can be restored.

See [deployment/BACKUP_AND_RECOVERY.md](deployment/BACKUP_AND_RECOVERY.md).

## Durable privacy rule

Prefer removing unnecessary capability from the system over promising that a powerful capability will never be abused.

That means:

- no mandatory central Wabi service;
- no hidden global identity graph;
- no E2EE claim while the server can decrypt the content;
- no private-content AI scanning hook by default;
- no accidental experimental sync/write surface exposed as production infrastructure;
- no silent external-service dependency where an operator believes the deployment is fully local.
