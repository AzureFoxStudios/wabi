# The Discord companion

Wabi's rail gets one more place: **Discord**, where a person's own Discord servers are listed
beside their Wabi projects. Choosing one shows that server's name, picture and the role Discord
says they have. Channels, messages and voice stay in Discord, and Discord's own pages open in the
browser. Nothing of Discord's content passes through this server.

Built on `arena/e0f99b41-wabi` (branched from `4656514`). Draft pull request, not merged.

## What a person sees

| Where | What |
|---|---|
| The rail | A pill under Wabi, in Discord's `#5865F2`, with a warn dot while no account is connected. Its name says the state: connected, not connected, not set up here, could not be loaded |
| The sidebar | The person's Discord servers, the one they own first, then alphabetically. Each row is the server's picture (or its initials) and its name. The foot of the list holds **Manage connection** and the line "Only you · this account" |
| The stage | The chosen server: its picture large, its name, the role tag from the permissions Discord shared, a way to open it in Discord, and the panel that says what this companion never does |
| **Back to Wabi** | Puts the project, the tab and the scroll position back exactly as they were |

The rail is offered when this server has a Discord application, or when this person's account is
already linked — so a server that drops its credentials does not take somebody's own record away
from them. A server that never set Discord up shows no tile at all: nobody is handed a door to a
companion that is not there. A guest is never offered one either, because the status call is
refused and no answer arrives.

Wabi's own sidebar is *replaced*, never duplicated: the same `.channel-sidebar` shell, the same
masthead row, the same list, drawn from Discord's answer instead of the room list. The project
navigation underneath is untouched — the Wabi stage stays mounted but hidden and `inert` while
Discord owns the window, which is what brings the project, the tab and the scroll position back
without a reload. On a phone the companion is not offered at all: the phone shell keeps Wabi's own
navigation.

## Connecting an account

Official OAuth 2.0, authorization code, two scopes and no others:

```
identify guilds
```

1. **Connect Discord** asks `POST /api/discord/link/start`. The server answers with Discord's own
   `https://discord.com/oauth2/authorize` address for this application, with an unguessable
   `state` (256 random bits) and `prompt=consent`, and sets an HttpOnly `SameSite=Lax` cookie
   holding that state. The person is sent to Discord's own page in a window of its own.
2. Discord returns the browser to `GET /api/discord/link/callback` on this server. The state must
   match both a pending link **and** this browser's cookie — a return in another browser, or one
   that did not begin here, does nothing (this is what stops a login-CSRF). The pending link is
   taken out before anything is asked of Discord, so a replay finds nothing.
3. The server exchanges the code, reads `GET /users/@me` and `GET /users/@me/guilds` **once**,
   then hands the token straight back with `/oauth2/token/revoke`. No token is stored: there is
   nothing to scrape and nothing to replay.
4. What is kept, in `discord_links.json` in the data directory, one record per Wabi account:
   Discord's user id, the username, the display name, the picture *address*, and each server's
   id, name, picture address, `owner` flag and permission bits, plus when it was linked.
   No email, no locale, no token, no member, no message, no channel.

The return page is a page of this server, `no-store`, `default-src 'none'`, one nonce'd script. It
says how it went and calls out on the `wabi-discord` `BroadcastChannel`, which the Wabi tab is
listening to (`listenForReturn` and `consumeDiscordReturn` in `discordCompanion.ts`); the tab then reads `/status` for
itself. A link Discord itself refused shows the page with "Discord was not connected", and the
Wabi tab is unchanged. A return that brings no state of this server's — an expired one, or one
that began in another browser — is refused with 400 and the words to start again, the same shape
as Steam's return, and nothing is exchanged. `tests/authz_default_deny_contract.rs` pins that
refusal: every route refuses a caller with no credential unless the file says, by name, why not.

**Refresh from Discord** runs the same flow again and replaces the list with what Discord sends
now. **Disconnect Discord** asks once, then deletes that account's record — and only that
account's. Discord itself is not changed.

### The file

`discord_links.json` is written whole and atomically (`sidecar_store::write_whole`, mode 0600) by
one writer at a time, so two people connecting together cannot lose one another's record. A file
that cannot be read is reported to the person and logged; it is never quietly overwritten, because
somebody's record is in there and can be repaired by hand.

## For whoever runs the server

Three lines, then a restart. Without all three the routes say "not set up", the rail says so, and
the browser link is still there.

```bash
WABI_DISCORD_CLIENT_ID=...
WABI_DISCORD_CLIENT_SECRET=...
WABI_DISCORD_REDIRECT_URI=https://your-domain/api/discord/link/callback
```

In the Discord developer portal, the redirect must be added **exactly** as written above. The
redirect address must be `https`, with no credentials, query or fragment; `http` is accepted only
for `localhost`, `127.0.0.1` and `[::1]`, which is what a development machine uses. A wrong one
turns the companion off and writes one line to the log rather than half-working.

### Routes

| Route | Who | What |
|---|---|---|
| `GET /api/discord/status` | the signed-in person | `{configured, redirectUri, scopes}` and, if linked, `{linked, account, guilds, scopes, linkedAt}`. Guests are refused |
| `POST /api/discord/link/start` | the signed-in person | `{authorizeUrl, expiresIn}`, plus the state cookie. Four tries a minute, one pending link per account |
| `GET /api/discord/link/callback` | anonymous, by necessity | Discord's return. Strictly `code`, `state`, `error`, `error_description`, once each |
| `POST /api/discord/unlink` | the signed-in person | Forgets that account's record. No limit: repeating it changes nothing, and two identical calls must answer the same |

These are the only routes, and the module fetches nothing else from Discord: no messages, no
channels, no members, no voice. Requests to Discord go through one client that refuses plain http,
follows no redirect, gives up after five seconds to connect and fifteen overall.

## Why Discord does not open inside Wabi

Investigated, answered, and written into the app's own words ("Why Discord does not open inside
Wabi"):

- **Discord's own pages refuse to be framed.** `discord.com` sends `X-Frame-Options: DENY` and a
  frame policy that allows no ancestor; embedding the signed-in web app in a Tauri webview would
  mean going around that.
- **Wabi's own desktop shell refuses it too.** `src-tauri/tauri.conf.json` sets
  `default-src 'self'` with no `frame-src`, so a Discord frame could not load even if Discord
  allowed it. Widening the CSP for `discord.com` would weaken every other page of the app.
- **A second browser surface would still be a browser Wabi does not control.** It would not be
  able to sign in with the trust Discord gives its own browser, and a webview that is not the
  person's browser is exactly what "no self-bot, no scraping" forbids us from pretending about.

So the desktop app opens Discord's own address with the sanctioned opener (`open_external_url`),
which hands the person to the browser or the Discord app they actually trust. Deep links only, no
wrapping:

- `https://discord.com/channels/@me` for Discord itself
- `https://discord.com/channels/<server id>` for a server, built only from a snowflake the server
  checked

Every address the page can open is `https://discord.com/…`; the render checks assert it.

## What this companion never does

- No self-bot, and no sign-in token taken from a browser.
- No message, channel, member or voice data is fetched, at any point, by anything here.
- Nothing of Discord's content is carried through Wabi's server, and no Discord message is given
  to an AI.
- One record per account, readable by that account only, removable by that account only.
- No Discord token is kept after the exchange.

## When things are missing

| State | What the person gets |
|---|---|
| Credentials removed after a link | The account is still `linked`: its servers, and **Manage connection**, so the record can be taken away. The rail stays until it is |
| A server that never added Discord | No tile in the rail; nothing changes for anybody |
| No credentials behind an opened companion | "Discord is not set up on this server", the three lines an owner has to set, the redirect address, and **Open Discord in a new tab** |
| Signed in, not connected | "Connect your Discord account", what will be read, and the button |
| Closing the Discord window | "Finishing in Discord" with **I finished in Discord**, which asks the server again |
| The server cannot be reached | "This server did not answer. Try again in a moment." and **Try again** |
| Guest | No rail tile at all: the status call is refused, so nothing is offered |
| Phone | No rail tile; Wabi's own navigation stays |
| Linked, no servers | "No servers yet", with how to refresh after joining one |
| Saved server no longer in the list | The list falls back to the first server rather than opening a missing one |

## Files

| Path | What |
|---|---|
| `frontend/src/lib/components/DiscordSidebar.svelte` | The replaced sidebar: session row, every state, the server rows |
| `frontend/src/lib/components/DiscordWorkspace.svelte` | The stage: masthead, every state, the server card, the two "never" panels |
| `frontend/src/lib/discord/discordCompanion.ts` | The stores and the five actions; the return channel |
| `frontend/src/lib/discord/discordApi.ts` | The three calls, and the fixture that answers the same shape with no server |
| `frontend/src/lib/discord/discordLinks.ts` | Snowflakes, picture addresses, permission bits, the order, the normaliser |
| `frontend/src/styles/components/discord-companion.css` | Rail, list, stage, phone rules, all from Wabi's own variables |
| `core/crates/wabi-server/src/api/discord.rs` | The four routes, the exchange, the file |
| `docs/testing/DISCORD_COMPANION_2026-12-31.md` | What was run, what passed, and what could not be checked here |
