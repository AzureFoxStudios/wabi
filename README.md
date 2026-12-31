# Wabi

**A place of your own for your group.** Chat, calls, whiteboards, projects, maps and more, on a computer you choose instead of somebody else's cloud. Free and open source.

![A chat in Wabi: rooms on the left, a drawing between the messages, and who is here on the right](docs/pictures/chat.webp)

Wabi is for groups of friends, game teams, studios, clubs and classes. One of you runs it, on a spare PC or a rented server, and the others join with the app or in a browser. There is no Wabi company in the middle, no central account and no paid tier.

> **Wabi is in alpha.** It changes almost every day. Expect rough edges, and keep [backups](docs/deployment/BACKUP_AND_RECOVERY.md).

**[Get the app](#get-the-app)** · **[Make your own place](#make-your-own-place)** · **[What works, what's rough](#what-works-whats-still-rough)** · **[Who can read what](#who-can-read-what)** · **[Help](#help)**

## What's in it

- **Talk:** rooms, private chats, groups, replies, reactions, stickers, and a forum with votes.
- **Calls:** voice rooms you walk into, calls between two people, camera and screen sharing.
- **Make things:** project boards with a calendar and a timeline, whiteboards, a wiki, notes, documents and spreadsheets.
- **Show things:** galleries and albums, a viewer for 3D models and CAD drawings, a reader for long posts, EPUB and PDF.
- **Make it yours:** themes, profile pages, your own emotes and stickers. In English, Spanish and Thai.
- **Bring your own AI, or don't.** No AI gets in unless the server's owner allows it, and you can close any room to them.

| | |
|---|---|
| ![A project board with cards in four columns](docs/pictures/project.webp) | ![A gallery with drawings of two people](docs/pictures/gallery.webp) |
| ![A 3D model in the viewer](docs/pictures/3d.webp) | ![One Wabi window cut into six strips, each in another theme](docs/pictures/themes.webp) |

On a phone it runs in the browser:

![Three phone screens: a chat, a voice room and the list of rooms](docs/pictures/phone.webp)

*The people and chats in these pictures are made up.*

## Get the app

**[Download the current build](https://github.com/AzureFoxStudios/wabi/releases/tag/dev)** and pick the file for your computer. The version number in the names changes all the time, so go by the ending:

| You have | Take the file that ends in | How well it's tried |
|---|---|---|
| Windows | `_x64-setup.exe` | Nobody has tried it on a real Windows PC yet, only automatic checks have. It isn't signed, so Windows may warn you. |
| Debian, Ubuntu, Mint | `.deb` | Best tried of all of them. |
| Fedora and relatives | `.rpm` | Same app as the `.deb`, tried less. |
| Mac | `.app.tar.gz` | Can be older than the others, and nobody has tried it. |
| Android | `.apk` | A test build. The browser is the better choice for now. |
| iPhone, iPad | no file | Open your group's address in Safari and add it to the home screen. |

**Leave the `.AppImage` alone for now:** it has no microphone and no sound, and it crashes when a video plays.

Ignore what GitHub calls "Latest" on the right. That one is from January 2026.

You don't need the app to join a group. If it has an `https` address, a current browser will do.

## Make your own place

### With the app, for people on your Wi-Fi

1. Open Wabi and press **Make a place for your friends**.
2. Give it a name, pick your own name and a password, and press **Make it**.
3. Press **Invite a friend**. Wabi asks before it opens your place to the Wi-Fi, then shows a code to scan and a link to send. Each one is for one person and lasts 24 hours.

Your computer is the server now. When it's off, your place is closed. After a restart, **Let them in again** opens it.

This works inside your home network, and that traffic isn't encrypted, so only do it on a Wi-Fi you trust. Friends elsewhere need one of the ways below. More in the [hosting guide](docs/deployment/SELF-HOST-GUIDE.md).

### With Docker, for a server that stays on

You need Git and Docker with Compose (Podman works too).

```bash
git clone https://github.com/AzureFoxStudios/wabi.git
cd wabi
docker compose up -d --build
```

The first build takes ten minutes or more. Then open **http://localhost:3001** and make your account. **The first account owns the server, so make yours before you give anybody the address.**

After that, anybody who can reach the address can sign up. You change that in **Settings › Admin › Who can join**.

There is no database to set up and no config file to write. Everything your server knows is in the `data` folder: [back it up](docs/deployment/BACKUP_AND_RECOVERY.md), keys included. Without the keys a backup is worthless.

### So friends outside can get in

You need an `https` address. Browsers don't allow a microphone, a camera or encrypted chats without one.

- **Your own domain:** Wabi comes with a setup that gets the certificate by itself. [How](docs/deployment/FRESH_INSTALL.md#public-https)
- **Your provider gives you no public address, or you don't want to show yours:** put a small rented server in front. [How](docs/deployment/RELAY_VPS_WIREGUARD.md)
- **Nobody but you few:** a private network such as Tailscale or WireGuard. [All the ways, compared](docs/NETWORKING.md)

Without Docker, or from source: [Install](docs/deployment/INSTALL.md).

## What works, what's still rough

| | |
|---|---|
| Rooms, private chats, groups, roles, forum, wiki, gallery | Works |
| Project boards, whiteboards, notes, reader, 3D viewer, maps | Works. The whiteboard is still getting a lot of repairs |
| Calls, camera, screen sharing | Works. Bad connections and big calls still need work |
| Encryption of private chats | Experimental, [see below](#who-can-read-what) |
| Documents, spreadsheets, presentations | Preview. Keep a copy of anything you can't lose |
| Your own place from the desktop app | New. Tried on Linux, not yet on a real Windows PC or Mac |
| Android app | Test build |
| Add-ons that run on the server | Off by default. They can do anything the server can, so only use ones you trust |

The long list, with what was tested and how: [Project status](docs/PROJECT_STATUS.md).

Much of the code is written by AI agents and checked by other AI agents. No human security expert has gone over it yet. Keep that in mind before you put a server on the open internet.

### What Wabi is not

- **Not one big network.** Every place is on its own, with its own accounts. The app can hold several and switch between them, but they don't talk to each other.
- **Not a CAD program.** You can open drawings and models, look, measure and comment. You can't edit them.
- **Not fail-safe.** One computer holds your place. When it's down, your place is down until it's back or you restore a backup.

## Who can read what

- **Rooms:** whoever runs the server can read them. The app says so under the message box.
- **New private chats and groups** are encrypted on your devices before they're sent, once everybody in them has a device set up for it. If you don't want to wait, you can choose to write readable for the server instead. The app shows which one it is.
- **This encryption is experimental.** Nobody independent has checked it, and a dishonest operator could still get around it. Who writes to whom, and when, is always visible to the server.

So join places run by people you trust. The details are in [Privacy](docs/PRIVACY_STANCE.md) and [Encryption status](docs/ENCRYPTION_STATUS.md).

## Help

- **Something broke, or a button is in a stupid place?** [Open an issue](https://github.com/AzureFoxStudios/wabi/issues). Say what you did, what happened, and on which device.
- **You have a Windows PC, a Mac or an Android phone?** Just trying the app and telling us what happened helps a lot.
- **You found a security hole?** Don't write the details into a public issue. Open one that only says you found something, and we'll find a private way to talk.
- **You want to write code?** Start with [how it's built](docs/architecture/overview.md) and [AGENTS.md](AGENTS.md), which holds the rules for people and AIs.

The server is one Rust program with its own database, WabiDB, inside. The app is Svelte, and the desktop app wraps it with Tauri. There's a [terminal client](core/crates/wabi-tui/README.md) too. All documents: [docs](docs/README.md).

## Licence

[MIT](LICENSE). The 3D viewer contains three.js (MIT) and, for STEP and IGES drawings, facilities of the Open CASCADE Technology software (LGPL 2.1). Names, versions, licences and where the source is: [3d-viewer.txt](frontend/static/licenses/3d-viewer.txt), which every Wabi server also serves at `/licenses/3d-viewer.txt`.
