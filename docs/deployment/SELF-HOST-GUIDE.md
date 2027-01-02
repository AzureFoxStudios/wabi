# Host your Wabi community

Wabi runs one community on one Authority server. Your accounts, channels,
retained messages and uploads belong to that server. You can join other Wabi
servers from the same app; their accounts and data remain separate.

## Desktop hosting

The [current downloads](https://github.com/AzureFoxStudios/wabi/releases/tag/dev)
can host a place of your own. It was tried on Linux; nobody has told us yet how
it goes on a real Windows PC or a Mac. See
[desktop hosting](DESKTOP_HOSTING.md) for packaging and validation details.

A desktop package built from this source includes the server. Its users do not
need Git, Rust, Node, Docker or a separate database.

1. Open Wabi and press **Make a place for your friends**.
2. Say what it should be called, your name and a password. Under **More** you can
   choose the starting channels. This computer stores and runs your community.
3. Press **Make it**. Wabi starts its local server, checks that it is ready and
   creates the first owner. The first time takes up to a minute.
4. Press **Invite a friend**. Wabi asks whether to open the community to your
   Wi-Fi, then shows a code for a phone's camera and the same link to send. It is
   for one person and lasts 7 days. When your friend has joined, the page says so
   and leads you into the room.
5. **Hosting settings** stop or restart hosting and make a backup.

After quitting and reopening Wabi, the page says that your friends can't get in
yet. **Let them in again** starts the saved community with the same folder,
identity and port, and opens it to the Wi-Fi. If your home network gave this
computer another address in the meantime, the page shows the new one to pass on.

**I know, get on with it** takes the usual answer wherever there is one. It never opens
the community to the Wi-Fi. If you run servers already, **I already run servers**
leads to the full hosting settings and to this guide.

Creating an owner is a local operation. Desktop communities require an
invitation for additional accounts. Hosting controls only work inside the
local desktop app; joining a server never starts another server.

## Understand reachability

| Mode | Who can connect | What to do |
| --- | --- | --- |
| Local only | This computer | The default, and how every start begins. |
| LAN sharing | Devices that can reach this computer's network interfaces | Wabi asks first, then finds this computer's private IPv4 addresses and puts a Wi-Fi's on top, then the one its traffic goes out through; addresses of virtual machines and VPNs come last. It does not test reachability or open a firewall. |
| Internet hosting | People outside the LAN, after separate network setup | Configure a suitable HTTPS reverse proxy/tunnel and test from another network. The desktop app does not provision this automatically. |
| Private access | Enrolled clients on a separately configured private transport | Configure the transport and enrollment separately. An invitation alone does not establish a private connection. |

**LAN sharing uses HTTP.** Credentials, messages and uploads are not encrypted
in transit on that connection. Enable it only on a trusted network. The
listener accepts connections on all IPv4 interfaces, subject to your firewall;
it is not a firewall or a guarantee that only nearby devices can reach it.
Do not forward this HTTP port to the public internet. Sharing stays off until
an owner exists and returns to local-only when you quit and relaunch Wabi.
Changing sharing restarts the server and interrupts current connections.

To invite someone on your trusted network, press **Invite a friend**. Show the
one-use code to the person's camera or send the link next to it; nobody has to type
an address. If the phone can't open it, **It doesn't open?** under the code offers
this computer's other addresses. If none is found, connect to Wi-Fi or Ethernet and
try again. **Hosting settings** also accept a reachable private HTTP or public HTTPS
address and let you choose the invitation lifetime. **All invitations** is the list of
everything you have given out: who it is for, whether it was opened, who joined and
until when it works. There you copy a link again, give it more time or places, or take
it back. As long as nobody has been given the last one, **Invite a friend** shows the same one again.
The recipient can scan the code or press **I have an invitation** in the app and
paste the link. The page shows the name and picture of your community, asks for a
name and one password, and leads into the first text channel; a Welcome page
you have filled in comes before that. Existing members can sign in
using the server address. A loopback address such as `127.0.0.1` points to each
person's own computer and cannot be shared with someone on another device.

An invitation lets in one person for 7 days unless you choose otherwise: up to 500
people or no limit, and from an hour to forever. If the server itself goes down while an
account is being made, that can use up a place; the owner can give the same link another one. Invitations do
not open router ports, provision tunnels or prove network reachability. The
host screen hides its link and QR when the invitation on it runs out.

Tailcat is bundled as an optional private transport for Wabi clients. Its
current enrollment requires an existing Wabi account and registered device
key. It is **not yet an automatic first-time invitation path**: a new guest
cannot open today's LAN invitation from anywhere just because Tailcat is
installed. Browser-only remote invitations need a reachable HTTPS endpoint.

Since December 2026 (in `main` since 22 December 2026), guest
accounts (joining without a password) are off until the owner turns
them on in Settings › Admin › Who can join, and a server that never saved this
setting stops admitting new guests after the update; a guest then gets 403
"Guest access is disabled on this server". A server whose saved setting already
says guests are allowed keeps admitting them (older setup screens ticked that
box by default), so check the switch after updating. Since the same change, closing
guest access also signs out guests already inside, so a server that never saved
the setting signs out every guest at its first start after the update.

In `main` since 24 December 2026 (built 23 December 2026):

- Admins can switch guests off but not on, unless the owner turns on "Admins can
  turn guest access on" in the same place. It is off by default. In versions before
  that an admin can do both. After that update an admin who switches guests off
  cannot switch them back on without the owner.
- **The set-up of a new server** is nine short pages in the browser, with Back on each and a
  check at the end. Nothing is made before the last press. If the line breaks while it builds,
  what is made stays, and **Try again** makes only the rest. After a closed browser it
  asks the owner first and then goes on.
- **Every other choice** is under Settings › Admin › Rules overview, "Review set-up choices":
  eight short parts about rooms, admins, moderators, guests, bots, the rules
  for members, roles and recovery codes. Everything can be skipped, and what is not
  saved stays as it is. It never opens by itself.

Phone browsers require a secure context for geolocation, camera/microphone and
service workers; a plain LAN HTTP address does not provide one. Text connectivity
is not a calling or GPS test. Public access should use HTTPS, with calling/TURN
configuration and physical-device checks as separate work.

For the opt-in adult/test-account check-in board and no-internet mixed-phone
trial, see the [local field communications plan](../plans/2026-09-27-local-field-communications-trial.md).

## Linux runtime

The real Linux desktop app has passed local owner setup, invitations to a
second browser, restarts and native backup/restore. The app bundles the Rust
Authority; users do not need a language runtime or a database server. The GUI
uses Linux's GTK/WebKit runtime. `.deb`, `.rpm` and AppImage outputs are
configured, but installing the release-built packages on clean machines
remains an acceptance step. The locally built test executable is not a
portable Linux download.

Hosting lasts while Wabi and this computer are running. Always-on headless
Linux hosting uses the standalone Authority and an operator-managed service;
desktop hosting does not install a system service or autostart at boot.

## Closing, quitting, sleeping and restarting

- Closing the desktop window hides Wabi in the system tray; a running community
  keeps running. Open it again from the tray.
- **Quit** in the tray stops the owned server cleanly before exiting. **Stop**
  stops the community while keeping Wabi open. Other members lose connectivity
  while the server is stopped.
- A sleeping or powered-off computer cannot serve its community.
- Wabi is not installed as a background system service and does not launch at
  computer startup. Reopen Wabi and start the saved community after a reboot.
- An interrupted shutdown preserves the data. If startup reports a recovery
  error, keep the folder and restore a complete backup; do not delete keys or
  lock files to make the error disappear.

## Data and backups

Hosting settings show the data folder and offer **Open hosting folder**. Each
operating-system user profile has one local hosted community. Joined servers
remain in **My communities**. Moving to a different account or computer is a
migration, not a fresh empty setup over the old files.

**Backup** briefly stops the server, copies its complete data (including keys
and uploads), checks file hashes and resumes hosting if it was running.
Snapshots appear in the hosting folder's `backups` directory. After stopping
hosting, copy the entire hosting folder, including `host.json` and the snapshots,
to another disk using your file manager. A copy on the same disk
protects against some mistakes, but not disk loss. Backups contain community
secrets and server-readable content; keep them private. To restore from a
copied hosting folder, put the folder back, then choose the snapshot in hosting
settings and **Restore**; copying the data folder back by hand keeps every old
sign-in valid.

To restore an available snapshot, choose it in hosting settings and confirm.
Wabi validates the snapshot, stops hosting, restores through a staging folder
and keeps the previous data in `before-restore-…`. A failed startup retains
recovery files. It does not merge communities or delete the previous tree.

A restore signs every person out, the owner included. The restored community
gets a newly generated sign-in key (`jwt_secret`) and its first start signs
every account out, so every sign-in and every Lore connect token (`wabi-sync`
login) made before the restore stops working; the snapshot and the `before-restore-…` copy keep
their own keys, and the community identity stays the same. Everyone signs in
again with the password they had when the snapshot was taken. These come back
as they were in the snapshot: bans, role and password changes, bot keys revoked
since (they work again), invites revoked since and recovery codes used since.
Repeat those changes after restoring: ban again, revoke the bot keys again and
give out new recovery codes. No device gets notifications until
its person signs in again on it. The restore also empties the server's list of
web-push devices in `web_push.json`, keeping its server (VAPID) keys and each
member's notification settings. Alerts while the app is closed (background web
push) usually come back by themselves when the person signs in again on a
browser or installed app that still allows notifications and where they had not
switched them off. Otherwise they turn Notifications off and on again in
Settings › Notifications; if that does not help either, they tell the server's
owner. Notifications inside the open app and the desktop app's own
notifications return with the new sign-in.
Keep the saved `host.json` with a full hosting-folder backup: it records the
community identity, local port and data location. Restoring on a different
machine currently needs an operator migration; see
[backup and recovery](BACKUP_AND_RECOVERY.md) and
[desktop hosting](DESKTOP_HOSTING.md).

Live messages are intentionally not retained. Timed messages follow their
retention period. A backup cannot recover content that was never stored or
already expired.

## If something goes wrong

| Message or symptom | Next step |
| --- | --- |
| Server missing from this installation | Install a matching desktop hosting package. Do not download an arbitrary server executable into the app folder. |
| Another app is managing this community | Return to the running Wabi app or quit it before starting a second copy. |
| Address/port already in use | Stop the other service using the saved port and retry. Wabi does not kill it or silently move your saved community address. |
| Folder unavailable or permission denied | Restore access to the folder shown in hosting settings, then retry. |
| Missing keys, damaged settings or incomplete storage | Keep all original files and restore a complete matching backup. Wabi refuses to silently create a replacement identity. |
| Server failed to start | Open the hosting folder and inspect `logs`, including startup diagnostics. Retain the folder when reporting the failure. |
| Another device cannot join | Confirm LAN sharing, the host's actual LAN address, the displayed port and firewall access. Check that both devices can reach each other. |

## Standalone server and containers

Operators can still run the same Authority without the desktop app. Use the
current [installation guide](INSTALL.md), [fresh-install guide](FRESH_INSTALL.md)
and [backup and recovery guide](BACKUP_AND_RECOVERY.md). The normal server uses
embedded WabiDB, not an external SQL or SpacetimeDB service. Container host ports
and native launch arguments must match the chosen configuration; desktop ports
are assigned on first use and then saved.

Wabi does not provide federation, and no second server takes over when yours is
down. What helper computers can do is described in
[project status](../PROJECT_STATUS.md). Server operators can read current
messages and DMs; private transport and retention do not make content E2EE.

In chats with experimental encryption your server stores scrambled messages and
files, but you can still see who writes to whom and when. With photo previews
you can also tell which files are photos and how large each preview is. The app tells your members so. See
[what each of these means](../SECURITY-MODEL.md#who-can-open-an-uploaded-file).

## An address of its own

A community normally opens at the first page of its address, `https://wabi.example.org/`. With one line in
the server's environment (`.env` for Docker) it moves behind a word of your choice:

```bash
WABI_COMMUNITY_PATH=test
```

After a restart the community is at `https://wabi.example.org/test`. The first page then belongs to no
server in particular: it asks where somebody wants to go, lists the places this browser has been to, and
says how to get a place of one's own. It does not say that there is a community at `/test`, but it does not
hide it either: the name is in the page's source, and who may come in is decided by your settings as before.

- **Only the page moves.** The API, the live connection, uploads, invitations (`/join`) and copied links
  keep their addresses. Nobody is signed out, and what a browser keeps for this address stays: keys, drafts,
  the Planner.
- **Old links go on working.** `/?invite=…`, links to a message and notifications open the community, which
  then shows its own address. The installed web app also starts there.
- **In the apps** type the domain. The desktop app from this version on also takes `wabi.example.org/test`.
- **The word** may have letters, digits and hyphens, 32 at most. One that Wabi uses itself (`join`, `api`,
  `privacy` …) is not taken: the community stays at `/`, and the server's log says why.
- **Back again:** take the line out and restart. `/test` then says that there is no such page.
