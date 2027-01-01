# Discord beside Wabi

The server rail has a place for Discord. It opens the person's own list of Discord servers in the sidebar's column and one of them on the stage. Going back to Wabi changes nothing there: the project, the tab and every scroll position are where they were.

Discord itself stays at Discord. Messages, channels and voice open in Discord's own app or page. This server gets a person's Discord name and the list of their servers, and nothing else.

## What people see

| Where | What |
|---|---|
| Rail | A tile under the saved servers, where this server has a Discord application or the person has a list already. The rail also appears for it beside a single server |
| Phone | A row on the You page. The rows of the list are links that open the Discord app |
| Server switcher | A row, for the desktop app with its rail folded away |
| Behind the + in the rail | Without an application: one line **Discord, Not set up yet**, for the owner only. It opens **Server Center › Discord** with the steps, the address and the three settings to copy |
| Sidebar column | The servers, own ones first; a search from nine on; the account at the foot |
| Stage, one server | Picture, name, how many people, what the person may do there, **Open in Discord**, **Your channels** and, if that server has its public widget on, who is online and in which voice channel |
| Stage, account | When the list was read, refresh, disconnect, and what is kept |

**Your channels** are links somebody pasted from Discord ("Copy Link"), each with a name they gave it. Discord has no permission that would let Wabi list channels without a bot in that server.

**The widget** is Discord's public [server widget](https://docs.discord.com/developers/resources/guild#get-guild-widget). It is off until somebody who runs that Discord server switches it on. The browser asks `discord.com` directly when the page of that server opens. This server does not see it and nothing of it is kept.

While Discord is open, a call in Wabi keeps its bar, an incoming call rings and can be answered, and the panels on the right work. Opening a room, a message or the call leads back to Wabi.

The list is also kept on the device, so it opens without a connection. Signing out removes it there.

## Connecting

Official OAuth 2.0 with the scopes `identify` and `guilds`, PKCE (S256), and Discord's own page in a window of its own.

1. `POST /api/discord/link/start` gives the window a **ticket** (the OAuth `state`) and a **proof** that never leaves that window.
2. The person says yes at Discord. Discord sends that browser to `GET /api/discord/link/callback`. The server exchanges the code, reads the person and their servers once, and gives the key to the account back (`/oauth2/token/revoke`), also when an answer was no good or the browser left meanwhile. If Discord itself cannot be reached at that moment, the key is gone from this server all the same and runs out by itself.
3. The page after Discord shows whose Discord account goes to whose Wabi account and an eight-character **code**. In the same browser Wabi hears it by itself. In the desktop app or on another device it is typed.
4. `POST /api/discord/link/complete` needs ticket, proof and code, from the account that began. Only now is anything kept.

A return without a waiting ticket is refused with 400 and the words to start again.

A link somebody else sends cannot connect their Discord account to yours or yours to theirs: the ticket belongs to one Wabi account, and without the proof the code is worth nothing. A ticket ends ten minutes after the start, and after five wrong codes. Only an answer that reached the disk uses it up: when the line drops, the same window can say the code again and gets the same record. Loading the page after Discord again shows the same code again. No cookie is used, so it works from the apps and from another address too.

Refreshing is the same way again, because no key is kept. The channels stay. They are changed one by one (`PUT /places` with `add` or `remove`), so two devices do not undo each other.

## What is kept

`discord_links.json` in the data directory (mode 0600, written whole): for each Wabi account the Discord id, name, display name, picture address, each server's id, name, picture and banner address, owner flag, permission bits and size, the person's own channel links, and when the list was read. No email, no token, no message, no member. Only the account itself can read or remove it. A file that cannot be read is named in **Admin › Rules overview** and never overwritten.

Pictures come straight from Discord's picture host to the browser, without a referrer. Discord sees the visitor's address then, as with any picture on the web.

## For whoever runs the server

Make an application at [discord.com/developers](https://discord.com/developers/applications), add the redirect address under OAuth2, and set three variables:

```bash
WABI_DISCORD_CLIENT_ID=...
WABI_DISCORD_CLIENT_SECRET=...
WABI_DISCORD_REDIRECT_URI=https://your-domain/api/discord/link/callback
```

The address has to be the same in both places. It is `https`; plain `http` is accepted for an address at home (`localhost`, `192.168.…`, `*.local`). Anything else switches Discord off and writes one line to the log. **Server Center › Discord** shows the owner these steps with their own address filled in. Without the three there is no tile. People who connected before keep their list and can disconnect.

`WABI_DISCORD_STAND_IN` is for checks: the server then asks a small stand-in instead of Discord. It only takes an address on the same computer (`http://127.0.0.1:port`), and people are still sent to `https://discord.com`.

| Route | Who |
|---|---|
| `GET /api/discord/status` | signed in |
| `POST /api/discord/link/start` | signed in |
| `GET /api/discord/link/callback` | anybody; Discord sends the browser here |
| `POST /api/discord/link/complete` | signed in |
| `PUT /api/discord/places` | signed in |
| `POST /api/discord/unlink` | signed in |

Guests and AI accounts are refused.

## What cannot be here

- **Discord inside the page.** `discord.com` forbids other sites to frame it (`X-Frame-Options: DENY`), and Wabi does not work around that.
- **A sign-in taken from Discord's app, or an account driven by a program.** Neither exists here.
- **Messages.** They do not pass through this server, and no AI gets any.
- **Unread rooms.** A room that lies open under Discord counts as open, as it does under any other page: new messages there get no number. A private chat does keep its number until it is seen.

## Where it is

| | |
|---|---|
| `core/crates/wabi-server/src/api/discord.rs` | The routes, the exchange, the page after Discord, the file |
| `core/crates/wabi-server/tests/discord_companion_contract.rs` | The whole way against a stand-in |
| `frontend/src/lib/discord/` | The connection, the list, a server's page |
| `frontend/src/lib/components/DiscordSidebar.svelte`, `DiscordWorkspace.svelte` | The column and the stage |
| `frontend/scripts/discord-browser-smoke.mjs` | The whole way in a browser |
