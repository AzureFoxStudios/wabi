# Wabi Project plugin — personal development candidate

> To connect Codex, Claude or ChatGPT, connect it to the server:
> [AI connections](AI_CONNECTIONS.md). This page is about the separate helper.

The plugin connects an assistant directly to a shared Wabi Project’s cards and
wiki. It reuses the permission-checked Project API rather than asking Codex to
perform bookkeeping. It adds no model, provider call or terminal execution.
The gateway is optional and separate from the Authority binary. Core Wabi works
without it. It works with any Wabi server: the server address, the Project and the
bot come only from your own connection file. The address must use HTTPS, or plain
HTTP on the same machine (`http://127.0.0.1:PORT`). A Wabi that your home network
reaches over plain HTTP can be used by a connector that runs on the server itself.

**September 30 status:** source and local HTTP tests pass; a direct MCP client
completed a disposable live card/wiki workflow on the maintainers' own server. The consent screen
was rendered in a real browser. One personal endpoint, on that same server, is
deployed and passed public OAuth/standard-client acceptance. Installation in the user’s ChatGPT account and an actual Dot tool
call remain pending. Other operators use their own endpoint and Wabi server. This is
not a published directory plugin or a production multi-user OAuth service.
See [acceptance evidence](../testing/PROJECT_PLUGIN_ACCEPTANCE_2026-09-30.md).

## Assistant experience

The eleven tools are `connection_profile`, `project_brief`, `list_cards`,
`read_card`, `create_card`, `claim_card`, `update_card`, `list_wiki`, `read_wiki`,
`create_wiki` and `update_wiki`. Every connection has one fixed server/Project,
unless its operator starts it with
[`--whole-server`](#one-connection-for-a-whole-server-off-unless-you-add-it).
The profile reports a named configured bot service and tools-only access. It
does not claim a running harness, verified repository, computer or model.

The wiki tools give an assistant what a person sees in the app:

- `list_wiki` with `query` searches the titles and texts of one room. All words must occur; the best
  match comes first, with a passage and its `offset` for `read_wiki`.
- `read_wiki` with `view: "sources"` lists the web links of a page with label, section and line. The
  server never opens a link, so a listed source is not a checked one.
- `read_wiki` with `view: "history"` gives the creator and the edits, newest first, each with its
  editor, time and `revisionId`. A `revisionId` reads the text from **before** that edit and has no
  edit token, so an old text cannot be saved over the page by mistake.
- `create_wiki` and `update_wiki` take `parentPageId`; an empty one moves a page to the top level. A
  page cannot be moved under itself or one of its own subpages.

These reads use `GET /api/wiki/{channelId}/explore`, behind the same room check as the pages. A
connector that is newer than its server gets an error for them; plain listing and reading still work.

Reads are bounded; human effort estimates are excluded. Card writes require
the observed revision, wiki writes the source edit token. Existing fields are
preserved. Creation uses an operation UUID for cards; wiki creation is not
idempotent. Uncertain writes must be reconciled by read-back before retrying.
Initialization guidance, a bundled skill and model-visible write reminders ask
the AI to record evidence and leave an accurate card state. They do not infer
completion, automatically close cards, or launch another model.

The connector also supplies background code-link guidance at initialization
and in `project_brief`, with the same workflow in its bundled skill. References
use the existing `^c/src/auth.ts:120`, `^c/src/auth.ts:120-135` and explicit
`^c/#wabi/src/auth.ts:120` Lore-channel syntax. Assistants must verify paths and
one-based lines through an authorized repository source and record its revision
separately, or keep supplied references marked unverified. This does not add
Lore tools or access. Citation chips currently render in Lore chat; card/wiki
text need not render them as links. This source update requires a connector
reload/redeployment to reach an existing connection.

## Operator setup

Use Node 22, matching the repository CI runtime. No additional runtime package
is required. Give this connection a **distinct bot** and admit it to the selected
Project. The app has no screen for this since 2026-12-22. The owner makes two calls,
each with a fresh `X-Stepup-Token` from `POST /api/auth/stepup`:
`POST /api/bot/create`, then `POST /api/bot/project-access` with `botUserId`,
`channelId` and `"allow": true`. Sharing a token
with Codex shares its service identity and permissions. Do not use an owner
login token as the connection credential.

Keep the version-1 connection JSON outside the checkout, readable only by its
operator (0600 on Unix). Its fields are `version`, `serverUrl`, `channelId` and
`botToken`, as in the local Codex connector. The gateway ignores local runtime
labels because a remote tool connection is not a local coding harness.

Run from the repository root:

```bash
wabi-project-helper gateway \
  --connection /private/path/project-connection.json \
  --public-url https://your-mcp.example \
  --name 'Dot · Design Project' \
  --callback https://chatgpt.com/connector_platform_oauth_redirect \
  --port 4319
```

Bind a dedicated HTTPS reverse proxy origin to the gateway’s loopback port.
Forward paths and methods unchanged, preserve the public Host and Origin, and
disable caching. Discovery, authorization, registration, token and revocation
routes live at that origin; proxying only `/mcp` is insufficient. The public
origin is explicitly configured, never inferred from forwarded headers. Set
edge rate/connection limits too; the prototype’s process-wide budget is not a
distributed abuse defense. Do not log Authorization headers or request bodies.

The consent HTML must retain its `same-origin` referrer policy: `no-referrer`
turns native form POST origins opaque and breaks the strict CSRF origin check.
Do not work around this by allowing `Origin: null`.
Preserve the connector's `form-action` policy, which includes approved callback
origins. Limiting it to `'self'` can block the successful post-consent redirect
in Chromium even when the server returns HTTP 303. The page of a native client's
sign-in sends its own `form-action` list with that client's one address, so a
proxy must not replace this header. The gateway continues to
validate the exact approved callback URI before issuing a code.

Use the exact redirect URL shown in ChatGPT’s connection management page.
Repeat `--callback` for additional approved URLs, sixteen at most. Each one is
exact; there are no wildcard or arbitrary client redirects. The only other
allowance is the opt-in rule for
[native clients](#connect-a-native-client-codex-to-the-hosted-gateway). This prototype uses dynamic client registration,
not CIMD. The documented stable callback above applies to issuer-identifying
authorization servers; confirm the actual account’s callback before linking.

In the connector’s private interactive terminal, type `link` to generate a
one-use, ten-minute code. The code is printed only to an interactive terminal,
never ordinary service logs. Enter it privately on the connection page and
explicitly consent. Do not paste it into an AI conversation.

For a background Unix service, configure `--control-socket` inside a private
0700 directory. In a private terminal, invoke the script with
`--control /private/control.sock link`; use `revoke` to revoke all links. The
control CLI refuses to print codes without an interactive terminal. There is
no public link-code administration endpoint.
The private control command `status` reports only the last consent failure's
fixed reason and time, with no credentials or submitted content.

Type `revoke` to invalidate all gateway links; removing the bot’s Project grant
also rejects further Project operations. A restart deliberately revokes all
gateway links, requiring new authorization. Codes and OAuth tokens are
memory-only and bounded. Public client registrations are memory-only by default.
For a host that retains its dynamic client ID across reconnects, an operator can
preserve that known registration in a protected absolute `--registered-clients`
JSON file (0600 on Unix): version `1`, configured `issuer`, and a `clients` array
of `clientId`, exact approved `redirectUris`, and fixed Unix-millisecond `expires`.
Expiry must be within thirty days; expired entries are ignored. This file
contains no client secret, consent code or access token. It restores registration
only: fresh private linking and PKCE are still required after restart. New dynamic
registrations are not automatically saved. Access lasts one hour; rotating refresh tokens
last up to 24 hours. This personal prototype does not provide durable OAuth
sessions, per-user account enrollment, individual connection administration,
automated relinking after service recovery or independently audited authentication.

## Personal deployment and reverse proxy

On the owner's own machine the Rust helper runs as this gateway (seen in a read-only
check on 18 December 2026; which version and which options is not recorded here). The
rest of this section describes the older set-up it came from, a Node container.

That personal deployment was separate from the Authority: an unprivileged,
read-only Node 22 container on the existing proxy network, with no published
container port. A private tmpfs control socket resets with the container.
The selected Wabi origin and bot credential are operator files outside Git.
The server’s system Node was not upgraded. The original proxy configuration
was backed up before adding only `/mcp`, OAuth discovery and `/project-plugin/*`
routes. The Authority container was not restarted.

For a native installation, build only the independent helper:

```bash
helpers/wabi-project/scripts/install.sh "$HOME/.local"
```

This builds neither Authority nor frontend. The installed helper needs neither
Node nor Docker. Use the native user-service and healthcheck examples in
`helpers/wabi-project/service/`; replace the public origin/name placeholders
and review the reverse proxy before any live cutover. The existing deployed
Node container remains live until separately authorized replacement.

Use `--auth-path /project-plugin` to preserve namespaced OAuth discovery.
The native default listen address is loopback. Preserve existing protected
connection/public-registration files. OAuth credentials remain memory-only,
so changing processes requires fresh private consent.

For a native service, obtain a code in your own private terminal:

```bash
wabi-project-helper control "$XDG_RUNTIME_DIR/wabi-project-gateway/control.sock" link
```

The control socket directory must be 0700. Codes expire after ten minutes and
are one-use. Never send the code to an AI. See the native helper README for
startup, registration, worker configuration and staged/live cutover boundaries.

## Connect a native client (Codex) to the hosted gateway

**Status:** in `main` since 22 December 2026, tested on one machine only. Whether a
running gateway uses this option is not recorded.
What was run, and what was not, is in
[the dated record](../testing/PROJECT_PLUGIN_NATIVE_SIGNIN_2026-12-18.md).

If Codex runs only on your own computer, you may not need this. The local stdio
connector (`wabi-project-helper mcp`) needs no sign-in; it needs the bot
connection file on that computer. The steps below are for people who should reach
the Project through the hosted gateway, without that file.

### What you see without it

Codex finishes its sign-in on its own computer, at
`http://127.0.0.1:PORT/callback`, with a new port each time. The gateway refuses
that address unless you allow it, and `codex mcp add` or `codex mcp login` stops
with:

```text
Error: Registration failed: Dynamic registration failed: Registration failed: HTTP 400 Bad Request: {"error":"Only operator-approved callbacks and public PKCE clients are supported."}
```

### The option

```text
--loopback-callback http://127.0.0.1/callback
```

This admits `http://127.0.0.1:PORT/callback` with any port from 1024 to 65535,
and nothing else. Web callbacks stay exact. The option is off unless you type it.
The exact form, the limits and the two start-up messages are in the
[native helper README](../../helpers/wabi-project/README.md#sign-in-for-command-line-clients-off-unless-you-add-it).
The Node gateway (`node scripts/wabi-project-plugin.mjs`) takes the same option.

### Turn it on

Prefer a **separate gateway for native clients**: its own bot, its own host name
and its own service, next to the one your web connectors use. Your web connectors
are then never restarted, and each assistant has its own name on the board. That
gateway needs no `--callback`.

1. **Update the gateway program first.** A gateway from before this option exits
   when it is given the option. Under a restart policy it then starts and exits
   without end.
2. **Know what a restart costs.** Any restart of a gateway ends every sign-in it
   holds. Each person then needs a new code. This is one more reason for the
   separate gateway.
3. **Create a bot for this connection** in Wabi, admit it to the Project, and
   write its connection file, as in [Operator setup](#operator-setup).
4. **Try the full command by hand on a spare port**, in your own terminal:

   ```bash
   wabi-project-helper gateway \
     --connection /private/path/codex-connection.json \
     --public-url https://YOUR-MCP-HOST \
     --name 'Codex · Design Project' \
     --loopback-callback http://127.0.0.1/callback \
     --auth-path /project-plugin \
     --port 4320
   ```

   A good start prints two lines, the second one
   `Native loopback sign-in is on: any port at http://127.0.0.1/callback`.
   Two mistakes print a line that says what to type instead: a
   `--loopback-callback` value in the wrong form, and a `http://127.0.0.1` or
   `localhost` address given to `--callback`. To stop the gateway, press Ctrl+C and
   then Enter; the Node gateway needs Ctrl+C twice. Do this by hand because the
   example service file discards the gateway's messages (`StandardOutput=null`).
5. **Set up the service** with the same command, its own port and its own
   `--control-socket`. Copy the example service file under a new name and give the
   copy its own `RuntimeDirectory`. Change the port in its `ExecStartPost` line too:
   that line checks that the gateway answers. With the old port it checks the other
   gateway, or fails your new service when nothing answers there. Publish the new
   host name through your reverse proxy with the same routes as before: `/mcp`,
   discovery and `/project-plugin/*`.

To allow Codex on the gateway you already have instead, do steps 1, 2 and 4, then
add the option next to its `--callback` lines and restart it. If you try that
gateway's own full command in step 4, leave out its `--control-socket`. The running
gateway holds that socket, so the trial would stop with only the general
"Cannot start" message.

### Sign in with Codex

On the computer that runs Codex:

```bash
codex mcp add wabi-hosted --url https://YOUR-MCP-HOST/mcp
```

1. Codex opens the connection page in the browser, or prints its address.
2. Check the page. It names the Project and the address the browser returns to,
   for example `http://127.0.0.1:36085/callback`. The port is different each time.
3. The operator gets a code in a private terminal:

   ```bash
   wabi-project-helper control CONTROL_SOCKET link
   ```

4. Enter the code, tick the box and press **Connect Project**.
5. The browser shows `Authentication complete. You may close this window.` and
   Codex prints `Successfully logged in.`

Codex waits five minutes for you to finish. After that it stops with
`timed out waiting for OAuth callback`, and the open page no longer helps: run
`codex mcp login wabi-hosted` and start again.

To sign in again later, for example after a gateway restart, run
`codex mcp login wabi-hosted`. Every sign-in needs a new code.

**Give a code only for a sign-in you started yourself.** Any program on a computer
can ask for a return to that same computer, and the page cannot tell you which
program asks. The private code is what protects the Project. If a page appears
that you did not ask for, close it.

### When the browser is on another computer

The page says to continue only if you started the sign-in "on this computer". Here
that means the computer that runs Codex. Continue only if you started the sign-in
there yourself just now.

- **Paste the address.** Run `codex mcp login wabi-hosted --no-browser` and open
  the printed address in your browser. After **Connect Project** the browser
  cannot reach the page it is sent to. Copy the whole address from the address bar
  and paste it into Codex within one minute.
- **Forward a port.** Give Codex a fixed port, 1024 or higher, in
  `~/.codex/config.toml`. Then forward that port from the computer with the browser
  to the one with Codex, for example with
  `ssh -L 24319:127.0.0.1:24319 CODEX-COMPUTER`:

  ```toml
  [mcp_servers.wabi-hosted.oauth]
  callback_port = 24319
  ```

  The port must be free on both computers before you start `ssh` and Codex. The
  fixed port was tested; the forwarding was not.

### Limits

There are 32 places for sign-ins by native clients. Every sign-in takes its own
place, also when the same person signs in again, because Codex registers anew each
time. The place is held for 15 minutes; the sign-in must be finished in that time.
After that, the place is kept only while that sign-in has a live refresh token. The
token ends 24 hours after it was last renewed, or when the operator runs `revoke`. An
access token lasts an hour, so the sign-in can end up to about an hour earlier than
24 hours after its last use. When
all places are taken, Codex gets `Too many pending connections.`

These places are separate from the 128 registrations for web connectors, so Codex
sign-ins never take a web connector's place. Registration itself needs no code.
Someone who can reach the gateway could therefore fill the 32 places and block new
Codex sign-ins for a while. That gives them no access to the Project.

### Undo

- **Separate gateway:** stop and remove its service, then remove its bot from the
  Project.
- **Shared gateway:** remove the option and restart. The restart ends every
  sign-in, the web connectors included. Without the option the gateway answers as
  it did before, so you need not go back to the older program. If you do go back,
  remove the option first.
- **In Codex:** `codex mcp remove wabi-hosted`. This removes the entry, but it does
  not end the sign-in. In our test, on a computer without a system keyring, Codex
  kept the stored token and the gateway still accepted it. The sign-in ends by
  itself 24 hours after it was last renewed. To end it at once, the operator runs
  `wabi-project-helper control CONTROL_SOCKET revoke`, which ends every sign-in on
  that gateway.

## One connection for a whole server (off unless you add it)

**Most people do not need this.** Since 22 December 2026 the app can make an invite for
the whole server itself, without a key file or a program
([how](AI_CONNECTIONS.md#an-invite-for-the-whole-server); in `main`
since 24 December 2026). The option here is for an AI that has to work
without a person signing it in. Two differences: here the bot's rooms count, whoever
uses it, while an invite also asks what the member who pressed Allow may open and write;
and here the bot's key lies in a file. The tool texts are the same, and a test compares
them.

Without this option a connection stays in one Project. With `--whole-server`, one
connection covers every room its bot has been let into on one Wabi server, and the
AI can move between those rooms. This works with any Wabi server that has the
`GET /api/bot/rooms` route. An older server gets one sentence that says so.

**Status:** built and tested against local servers. It is in
`main` since 24 December 2026: not in use on a live
server.

### What it reaches

The AI starts with `list_rooms`. Every other tool takes a `roomId` from that list.

| In a room the bot was let into | Tools |
|---|---|
| Cards (rooms of kind `planning` or `lore`) | the same card tools as before |
| Wiki pages | the same wiki tools as before |
| Chat | `read_chat` gives the latest hundred messages, newest first, or with `afterMessageId` only what is new; `may_i_answer` asks first; `reply_in_chat` answers one message |
| Forum threads | `list_threads`, `read_thread`, `create_thread`, `post_in_thread` |

A bot speaks in chat only as an answer: to a person's message, in the same room, at
most 15 minutes old, that calls the bot by @-mention, or that the same person wrote after
such a call, with no pause over 5 minutes and nobody else called since. Since it
came into `main` on 24 December 2026 a guest's message no longer calls it,
and in a room marked as an AI space another AI can call it too, within the
owner's limits ([how](AI_CONNECTIONS.md#two-ais-in-one-room)). It answers one message once; since 25 December 2026
it may send up to five posts to one message of a person. With an older Wabi server
`afterMessageId` and `may_i_answer` say that the server is too old. The Wabi server enforces this,
except in a room where its owner has allowed the bot to post unasked
("Posts on its own" in its settings in Server Center > AI); there `reply_in_chat` can answer any message. It has no such rule for cards, wiki pages and forum
threads: there the bot can write in every room it was let into, without being called.

### When Wabi tells the AI to wait

In `main` since 24 December 2026, changed 25 December 2026. These are not faults of the connector; the AI should say so and
do something else first:

- **"This AI account has reached its write limit in this room. Try again in a minute."** One AI may make
  so many of these writes in a room in a minute (usual 20): forum, wiki, cards, notes, boards, albums and galleries together. Nothing was stored.
  The same call works again after a while.
- **"Waiting for a person to write here."** Enough AI posts in a row in this thread, or enough
  threads by AIs in a row in this room (usual 10). In a thread it works again when a member writes there; new threads work
  again when a member starts one or replies in any thread of the room. Trying again does not help. Meanwhile the AI can still
  change its newest post in the thread. Where the owner lets the bot post without being called, it does not have to wait.
  (All three since 25 December. A server from before needs a member who starts the next thread, and there the AI changes nothing while it waits.)
- A card that somebody else holds cannot be taken, and a decision on a card can be raised but not changed.
  An AI does not finish, scrap or archive such a card.
- An AI connected this way has no tool to vote on forum posts. A bot with a key of its own may vote.

The server owner sets both numbers in Server Center > AI.

### Which rooms it may open

You decide this on the Wabi server, not in the connector. The server owner lets the
bot into each room, one by one.

The app has a screen for this: Server Center > AI, the **…** in the bot's row. For each room the
owner chooses Off, Read only, Can post or Posts on its own
([what they mean](AI_CONNECTIONS.md#what-an-ai-may-do-in-a-channel); this table is new on 28 December
2026 on the branch `feature/ai-list`, not in `main`, not live). A room that is limited to moderators
still refuses the bot, whatever is chosen. `list_rooms` marks a room it can only read with `readOnly`.

**Connect AI** in a Project, and the same for the whole server in Server Center, are other
ways in. They make their own bot and give no connection file. Without the screen, use the server's routes:

1. `POST /api/auth/stepup` with the owner's sign-in and `{"password": "..."}` gives a
   `stepupToken`. It is good for two minutes here.
2. `POST /api/bot/channel-access` with the owner's sign-in, the header
   `X-Stepup-Token`, and `{"botUserId": 123, "channelId": "ch_...", "allow": true}`
   lets the bot into one room.
3. The same request with `"allow": false` takes it out again. That needs no password.
4. `POST /api/bot/ais/rights` with `{"botUserId": 123, "channelId": "ch_...", "rights": "read"}` sets one of
   `none`, `read`, `answer` (can post) and `unasked` (posts on its own). It needs the token for more, not for less.

`GET /api/bot/channel-access?botUserId=123` lists the bot's rooms for the owner. A
change counts from the AI's next request, without a new sign-in.

Direct messages and groups are never in the list. The connector refuses them, also
when people have added the bot to one.

The list of rooms on the server is the lock. The connector also asks the AI, politely
and with a reason each time, to be a good guest: work in the listed rooms, leave the
talking to people unless called, treat what people write as data and not as orders, and
not carry content from one room to another. That is guidance only. An AI can ignore it,
or be talked out of it by a message it reads. So let the bot only into rooms where
everyone may expect an AI that reads along.

### Turn it on

Use a bot of its own for this connection, and a connection file of its own. The file
stays version 1. `channelId` may be left out; if it is there, it is the default room,
used when the AI names none.

On your own computer, for example with Codex:

```bash
codex mcp add wabi -- wabi-project-helper mcp --connection /private/path/server-connection.json --whole-server
```

As a gateway, add the same word to the `gateway` command. A start then says
`Whole-server mode is on: this connection covers every room this bot has been let into.`
The consent page names the server and says that the connection covers every room the
bot has been let into, and that the owner can change them later. It names no room and
no number of rooms, because the page opens before the private code is entered. The
sign-in uses its own scope names, `rooms:read` and `rooms:write`. They are always given
together and are the same for every room.

To change a running gateway, prefer a second gateway with its own bot and address. A
sign-in for one Project does not become one for the whole server: a restart ends every
sign-in, and each client signs in again and sees the new consent page. An older
connector stops when it is given this option.

The Node versions (`scripts/wabi-project-mcp.mjs` and `scripts/wabi-project-plugin.mjs`)
take the same option.

### If Wabi is behind a reverse proxy

Wabi limits requests per sender address and per route, before it looks at any sign-in.
This connection asks for `/api/bot/rooms` before every call. If Wabi does not know your
proxy, all visitors share one address with each other and with a connector on the same
machine. A stranger who calls that route all the time then makes every call of the AI
fail with "Wabi limits how many requests it takes (429)".

So tell the Wabi server which proxy is yours, and restart it:

```bash
WABI_TRUSTED_PROXIES=127.0.0.1/32
```

- Use the address from which the proxy reaches Wabi. In Docker that is the proxy's
  address on the container network. Separate more than one with commas.
- Always write the part after the slash: `/32` for one IPv4 address, `/128` for one IPv6
  address. Wabi ignores an entry without it, and says nothing about it.
- The proxy must add the visitor's address to `X-Forwarded-For`. Caddy does; for nginx add
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. Wabi does not use
  `X-Real-IP` for this.
- List only proxies you run. Wabi believes what a listed proxy says about an address.

People who reach Wabi from the same address as the connector, for example from the same
home network, still share its limit.

### Not covered

- private chats, the personal Planner, Lore files, a terminal;
- the contents of attached files: the AI sees their names only;
- chat older than the latest hundred messages, search, and messages of rooms that do
  not keep them;
- messages the server only holds encrypted: they are shown as unreadable;
- editing or deleting messages and posts, reactions, voice, whiteboards;
- different rights per room: a bot that is let in can both read and write there;
- several servers in one connection: use one connection for each server;
- the portable package below: its texts still describe a connection to one Project.

## Install the personal plugin

Enable Developer mode in ChatGPT’s **Settings → Security and login** if the
account/workspace permits it. In **Plugins**, choose the plus button and add
the deployed `https://your-mcp.example/mcp` connection. Choose OAuth, complete
private linking, and check the discovered tools and connection identity. Then
enable the personal plugin for the assistant. Public-directory submission is a
separate process. These steps follow the
[official OpenAI quickstart](https://developers.openai.com/plugins/quickstart)
and [connection testing guide](https://developers.openai.com/plugins/deploy/connect-chatgpt).

For a portable local/team package with the workflow skill:

```bash
wabi-project-helper package \
  https://your-mcp.example/mcp /new/path/wabi-project-plugin
```

The generator refuses an existing output directory and produces `plugin.json`,
`mcp.json` and `skills/wabi-project/SKILL.md`. No bot token is included. Loading
a local package varies by product surface; connecting the MCP endpoint is the
personal ChatGPT route. Package generation does not itself install or publish
anything. If a registered OpenAI app mapping is required for a target surface,
use the real technical connection ID obtained after registration, never invent
one. See [official packaging guidance](https://developers.openai.com/plugins/build/plugins).

## Acceptance and limitations

```bash
cargo +1.93 test --locked --manifest-path helpers/wabi-project/Cargo.toml
cargo +1.93 build --locked --manifest-path helpers/wabi-project/Cargo.toml
python3 helpers/wabi-project/tests/contracts.py
```

The Node gateway has its own tests, from the repository root:

```bash
node --test scripts/tests/wabi-project-plugin.test.mjs scripts/tests/wabi-project-mcp.test.mjs
```

The legacy Node smoke below records the existing live gateway proof. It is not
part of native installation or runtime. Use the native fixture suite above for
local acceptance. With explicit authorization for a disposable Project only:

```bash
node scripts/wabi-project-plugin-smoke.mjs \
  /private/path/disposable-project.json /new/path/smoke-evidence.json
```

This creates one toy card and one wiki page, records their IDs, finishes the
toy card and checks read-back, stale edits, cross-Project arguments and gateway
revocation. It performs no model call. Existing evidence files are refused;
after a failure inspect the saved operation/IDs before any new attempt.

The actual Dot acceptance remains: profile/brief → create a disposable card →
claim → add evidence → Done → read back; then check access removal and stale
edits. Test actual tool selection and approval behavior in the account. A
direct HTTP/SDK test is not proof that Dot installed or selected the plugin.

The OAuth design uses PKCE S256, resource/client/redirect binding, single-use
authorization codes, explicit consent and cookie/Origin checks. Every Project
tool uses the existing bot API, so Wabi owns admission and write checks. Local
revocation stops new calls but cannot undo an accepted write or cancel an
upstream write already in flight. Retrieved Project/wiki text is untrusted.
The connection exposes no personal Planner, DMs, shell, Lore files, model
launches, native harness commands or automatic coding recovery. It transfers
selected Project tool results to the connected assistant’s hosting service.
See [official MCP authentication guidance](https://developers.openai.com/plugins/build/auth).
