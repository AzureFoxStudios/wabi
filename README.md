# Wabi

**A place of your own for your group.** Chat, calls, whiteboards, projects, maps and more, on a computer you choose instead of somebody else's cloud. Free and open source.

![A chat in Wabi: rooms on the left, a drawing between the messages, and who is here on the right](docs/pictures/chat.webp)

Think Discord, but it runs on your own computer and brings the tools for making things too. It's for groups of friends, game teams, studios, clubs and classes: one of you runs it, on a spare PC or a rented server, and the others join with the app or in a browser. There is no Wabi company in the middle, no central account and no paid tier.

> **Wabi is in alpha.** It changes almost every day. Expect rough edges, and keep [backups](docs/deployment/BACKUP_AND_RECOVERY.md).

**[Get the app](#get-the-app)** · **[Make your own place](#make-your-own-place)** · **[What works, what's rough](#what-works-whats-still-rough)** · **[Who can read what](#who-can-read-what)** · **[Help](#help)**

## What's in it

- **Talk:** rooms, private chats, groups, replies, reactions, stickers, and a forum with votes.
- **Calls:** voice rooms you walk into, calls between two people, camera and screen sharing.
- **Make things:** project boards with a calendar and a timeline, whiteboards, a wiki, notes, documents and spreadsheets.
- **Show things:** galleries and albums, a viewer for 3D models and CAD drawings, a map, a reader for long posts, EPUB and PDF.
- **Make it yours:** themes, profile pages, your own emotes and stickers. In English, Spanish and Thai.
- **Bring your own AI, or don't.** No AI gets in unless the server's owner allows it, and the owner can close rooms to them.

| | |
|---|---|
| ![A project board with cards in four columns](docs/pictures/project.webp) | ![A gallery with drawings of two people](docs/pictures/gallery.webp) |
| ![A 3D model in the viewer](docs/pictures/3d.webp) | ![One Wabi window cut into six strips, each in another theme](docs/pictures/themes.webp) |

On a phone it runs in the browser:

![Three phone screens: a chat, a voice room and the list of rooms](docs/pictures/phone.webp)

*The people and chats in these pictures are made up.*

## Get the app

**Got an invitation from a friend?** Open the link in your browser, that's all. Or get the app, press **I have an invitation** and paste the link.

Pick the file for your computer. All of them, with their dates, are on the [download page](https://github.com/AzureFoxStudios/wabi/releases/tag/dev).

| You have | Take | How well it's tried |
|---|---|---|
| Windows | [`Wabi-windows-setup.exe`](https://github.com/AzureFoxStudios/wabi/releases/download/dev/Wabi-windows-setup.exe) | Tested on Windows 11, by one person so far. It isn't signed, so Windows may warn you: press **More info**, then **Run anyway**. |
| Debian, Ubuntu, Mint | [`Wabi-linux.deb`](https://github.com/AzureFoxStudios/wabi/releases/download/dev/Wabi-linux.deb) | Best tried of all of them. You can't record calls in it (a browser can), and on Mint it can't share your screen. |
| Fedora and relatives | [`Wabi-linux.rpm`](https://github.com/AzureFoxStudios/wabi/releases/download/dev/Wabi-linux.rpm) | Same app as the `.deb`, but nobody has told us yet how this file does. On Bazzite or a Steam Deck the browser is easier. |
| Mac | `Wabi.app.tar.gz`, on the download page | Can be older than the others, and nobody has tried it. |
| Android | [`Wabi-android-arm64-debug.apk`](https://github.com/AzureFoxStudios/wabi/releases/download/dev/Wabi-android-arm64-debug.apk) | A test build. To install a newer one you have to remove the old one first, and that deletes what is only on the phone, the keys of encrypted chats too. The browser is the better choice for now. |
| iPhone, iPad | no file | Open your group's address in Safari and add it to the home screen. |

**The `.AppImage` is for a Linux where neither the `.deb` nor the `.rpm` fits.** Microphone, sound and videos work in it. Its camera doesn't, videos from an iPhone don't play, and other videos from phones have no sound. Only automatic checks have tried it so far.

**Videos from phones on Mint and Ubuntu** need one more package: `sudo apt install gstreamer1.0-libav`.

Ignore what GitHub calls "Latest" on the right. That one is from January 2026.

## Make your own place

**Everybody in the same house?** Use the app, it takes a few clicks. **Friends elsewhere?** Then you need Docker and an `https` address, and it helps to have run a server before.

**Messages disappear after 24 hours unless you say otherwise.** With Docker the first screen asks how long to keep them. In the app, set it in each room's settings.

### With the app, for people on your Wi-Fi

Tried on Linux. Nobody has told us yet how this goes on a real Windows PC or a Mac.

1. Open Wabi and press **Make a place for your friends**.
2. Give it a name, pick your own name and a password, and press **Make it**.
3. Press **Invite a friend**. Wabi asks before it opens your place to the Wi-Fi, then shows a code to scan and a link to send. Each one is for one person and lasts 24 hours.

Your computer is the server now. Your place is open while Wabi runs: closing the window is fine, quitting Wabi or letting the computer sleep is not. After a restart, **Let them in again** opens it.

Friends who come in with a browser can chat, but not call or use encrypted chats, because browsers only allow that on `https`. For calls they need the Wabi app on a computer.

What goes over your Wi-Fi this way isn't encrypted, so only do it on one you trust. More in the [hosting guide](docs/deployment/SELF-HOST-GUIDE.md).

### With Docker, for a server that stays on

You need [Git](https://git-scm.com/downloads) and [Docker](https://docs.docker.com/get-started/get-docker/).

```bash
git clone https://github.com/AzureFoxStudios/wabi.git
cd wabi
docker compose up -d --build
```

The first build takes ten minutes or more. Then open **http://localhost:3001** and make your account. **The first account owns the server**, so do it right away. The same screens ask who may join. If you leave that open, anybody who can reach the address can sign up. You can change it later in **Settings › Admin › Who can join**. The rest of the set-up waits in Admin until you want it.

**On a rented server,** a stranger could get there before you. So before you start it, write this line into a file called `.env` in the `wabi` folder:

```dotenv
WABI_PORT_OUT=127.0.0.1:3001
```

Start it, run `ssh -L 3001:localhost:3001 you@your-server` on your own PC, and open http://localhost:3001 there.

There is no database to set up. Everything your server knows is in the `data` folder. For a [backup](docs/deployment/BACKUP_AND_RECOVERY.md), stop the server with `docker compose stop` and copy the whole folder, because the keys are in it too. If you wrote keys into `.env` yourself, copy that as well: without the keys a backup is worthless.

**A newer Wabi:** make a backup, then run `git pull` and `docker compose up -d --build` in the `wabi` folder. [More about upgrades](docs/deployment/FRESH_INSTALL.md#9-upgrades).

### So friends outside can get in

You need an address that starts with `https`. Without one, browsers allow no microphone, no camera and no encrypted chats. For that you need a domain, which costs a yearly fee.

- **Domain and an open port:** Wabi's setup gets the certificate by itself. Your router has to pass ports 80 and 443 on to the server. [How](docs/deployment/FRESH_INSTALL.md#public-https)
- **Your provider won't let anybody in, or you don't want to show your home address:** put a small rented server in front. [How](docs/deployment/RELAY_VPS_WIREGUARD.md)
- **Only a few of you, without a domain:** a private network such as Tailscale or WireGuard. That gives you no `https` by itself, so take the Wabi app on a computer for calls and encrypted chats. [All the ways, compared](docs/NETWORKING.md)

The first two are new and were only tried on a test machine. If you get stuck, [tell us where](https://github.com/AzureFoxStudios/wabi/issues).

Without Docker, or from source: [Install](docs/deployment/INSTALL.md).

## What works, what's still rough

| | |
|---|---|
| Rooms, private chats, groups, roles, forum, wiki, gallery | Works |
| Project boards, whiteboards, notes, reader, 3D viewer, maps | Works. Nobody has tried the whiteboard with a real pen yet |
| Calls, camera, screen sharing | Works. On a weak line the pictures pause before the voices do. In a group with cameras on, a line that suddenly gets very weak can still go silent for a minute or more. Nobody has tried calls on a real phone line yet |
| Encryption of private chats | Experimental, [see below](#who-can-read-what) |
| Documents, spreadsheets, presentations | Preview. Keep a copy of anything you can't lose |
| Your own place from the desktop app | New. Tried on Linux, not yet on a real Windows PC or Mac |
| Android app | Test build |
| Add-ons | A few come with Wabi and can be switched on. Installing ones made by others isn't possible yet |

The long list, with what was tested and how: [Project status](docs/PROJECT_STATUS.md).

Much of the code is written by AI agents and checked by other AI agents. No human security expert has gone over it yet. Keep that in mind before you put a server on the open internet.

### What Wabi is not

- **Not one big network.** Every place is on its own, with its own accounts. The app can hold several and switch between them, but they don't talk to each other.
- **Not a CAD program.** You can open 3D models and drawings, look and measure, and mark up 2D drawings. You can't edit them. DWG files need an extra program on the server.
- **Not fail-safe.** One computer holds your place. When it's down, your place is down until it's back or you restore a backup.

## Who can read what

- **Rooms:** whoever runs the server can read them. The app says so under the message box.
- **New private chats and groups** are encrypted on your devices before they're sent, once everybody in them has a device set up for it. If you don't want to wait, you can choose to write readable for the server instead. The app shows which one it is.
- **This encryption is experimental.** Nobody independent has checked it, and a dishonest operator could still get around it. Who writes to whom, and when, is always visible to the server.

So join places run by people you trust. The details are in [Privacy](docs/PRIVACY_STANCE.md) and [Encryption status](docs/ENCRYPTION_STATUS.md).

## Help

- **Something broke, or a button is in a stupid place?** [Open an issue](https://github.com/AzureFoxStudios/wabi/issues). Say what you did, what happened, and on which device.
- **You have a Windows PC, a Mac or an Android phone?** Just trying the app and telling us what happened helps a lot.
- **You found a security hole?** Don't write it into a public issue. Use [Report a vulnerability](https://github.com/AzureFoxStudios/wabi/security/advisories/new) instead. Only we see that.
- **You want to write code?** Start with [how it's built](docs/architecture/overview.md) and [AGENTS.md](AGENTS.md), which holds the rules for people and AIs.

The server is one Rust program with its own database, WabiDB, inside. The app is Svelte, and the desktop app wraps it with Tauri. There's a [terminal client](core/crates/wabi-tui/README.md) too. All documents: [docs](docs/README.md).

## Licence

[MIT](LICENSE). The 3D viewer contains three.js (MIT) and, for STEP and IGES drawings, facilities of the Open CASCADE Technology software (LGPL 2.1). Names, versions, licences and where the source is: [3d-viewer.txt](frontend/static/licenses/3d-viewer.txt), which every Wabi server also serves at `/licenses/3d-viewer.txt`.
