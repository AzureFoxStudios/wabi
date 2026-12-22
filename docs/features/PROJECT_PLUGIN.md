# Wabi Project plugin — personal development candidate

> To connect Codex, Claude or ChatGPT, use the invite in the Project's Assistant view:
> [Connecting an AI to a Project](AI_CONNECTIONS.md). This page is about the separate helper.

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
`create_wiki` and `update_wiki`. Every connection has one fixed server/Project.
The profile reports a named configured bot service and tools-only access. It
does not claim a running harness, verified repository, computer or model.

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

The user’s personal deployment is separate from the Authority: an unprivileged,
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

**Status:** a candidate in source, tested on one machine only and not deployed.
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
token ends 24 hours after its last use, or when the operator runs `revoke`. When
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
  itself 24 hours after its last use. To end it at once, the operator runs
  `wabi-project-helper control CONTROL_SOCKET revoke`, which ends every sign-in on
  that gateway.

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
node --test scripts/tests/wabi-project-plugin.test.mjs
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
