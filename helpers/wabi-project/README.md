# Native Wabi Project helpers

Independent Rust helper replacement for Project MCP and the optional API AI
worker. It does not build the Authority, frontend, Office or media services.
The owner's own gateway runs this helper (seen in a read-only check on 18 December 2026).

## Install

Requires Rust 1.93 and a system C linker for source builds, and system CA roots
for HTTPS. Installed helpers require neither Rust, Node nor Docker. Run:

```sh
./scripts/install.sh "$HOME/.local"
```

For an offline build with cached crates, use:

```sh
cargo +1.93 build --release --offline --locked --manifest-path Cargo.toml
install -m755 target/release/wabi-project-helper "$HOME/.local/bin/wabi-project-helper"
```

The one executable provides `gateway`, `mcp`, `worker`, `agent`, `package`,
`control` and `health` commands. The installer also creates the familiar
`wabi-project-{plugin,mcp,worker,agent}` and `package-wabi-project-plugin` names.

## Gateway

Use the existing version 1 connection JSON. Its bot token remains scoped by
the Authority to the configured Project. Protect the directory as 0700 and
connection file as 0600. With your existing configuration:

```sh
wabi-project-helper gateway \
  --connection "$HOME/.config/wabi-project/connection.json" \
  --public-url https://YOUR-MCP-HOST \
  --name 'YOUR PROJECT' \
  --callback https://chatgpt.com/connector_platform_oauth_redirect \
  --auth-path /project-plugin \
  --control-socket "$XDG_RUNTIME_DIR/wabi-project-gateway/control.sock" \
  --listen 127.0.0.1 --port 4319
```

`--callback` takes one exact https address and may be repeated, sixteen times at
most. Under an http loopback `--public-url` (local tests) it also takes http
loopback addresses.

### Sign-in for command-line clients (off unless you add it)

A command-line client such as Codex finishes its sign-in on its own computer, at
`http://127.0.0.1:PORT/callback`, with a new port at every sign-in. No exact
`--callback` can list that. To allow it, add:

```sh
  --loopback-callback http://127.0.0.1/callback
```

Type the value exactly as `http://127.0.0.1/PATH`, without a port. PATH is one or
more parts of letters, digits, `_` or `-`, joined by single slashes. The whole
value has at most 128 characters, and the option may be given four times at most.
It admits `http://127.0.0.1:PORT/PATH` with any PORT from 1024 to 65535 and
nothing else: not `localhost`, not `[::1]`, not https, no query, no other path.
`--callback` may be left out when this option is given; the gateway then serves
command-line clients only.

A successful start prints one line for each entry:
`Native loopback sign-in is on: any port at http://127.0.0.1/callback`.
Two mistakes print their own line before the general "Cannot start" sentence:

- a `--loopback-callback` value that does not have the exact form, or more than
  four of them: `--loopback-callback must be typed exactly as http://127.0.0.1/PATH, ...`
- an http loopback address given to `--callback` under an https `--public-url`:
  `--callback takes https addresses when --public-url is https. ...`

Every other refused start prints the general sentence only. Neither line repeats
what you typed.

These sign-ins have their own 32 places, apart from the 128 registrations for web
connectors. Every sign-in takes its own place, also a repeated one by the same
person. A place is held for 15 minutes, and after that only while that sign-in
holds a live refresh token. A `--registered-clients` file cannot hold a loopback
address. Read [the setup steps](../../docs/features/PROJECT_PLUGIN.md#connect-a-native-client-codex-to-the-hosted-gateway)
before you add the option to a running gateway: a gateway program from before this
option exits when it is given the option, and every restart ends all existing sign-ins.

### One connection for a whole server (off unless you add it)

```sh
  --whole-server
```

The option works for `gateway` and for `mcp`. One connection then covers every room
its bot has been let into on one Wabi server, instead of one Project. The AI calls
`list_rooms` and names a room in each call. Next to cards and wiki it can read chat,
answer a message that calls the bot (or any message, in a room where the owner has
allowed the bot to post unasked), and use forum threads.

- The server owner lets the bot into each room in Server Center > AI and bots, in the bot's row,
  or with `POST /api/bot/channel-access` after a password step-up. The connector asks for
  the current rooms before every call, and the server still decides every request.
- Direct messages and groups are refused, also when the bot is in one.
- The connection file stays version 1. `channelId` may be left out; if it is there, it
  is the default room.
- The gateway has its own consent text and its own scopes, `rooms:read rooms:write`,
  and prints `Whole-server mode is on: ...` at the start.
- The instructions to the AI are guidance. The server is the lock.
- A Wabi server without `GET /api/bot/rooms` gets one sentence that says it is too old.
- If Wabi is behind a reverse proxy, name that proxy in the server's
  `WABI_TRUSTED_PROXIES`, with its `/32`. Otherwise a stranger can use up the request
  limit that this connection needs.

Read [what it reaches and what it does not](../../docs/features/PROJECT_PLUGIN.md#one-connection-for-a-whole-server-off-unless-you-add-it)
before you turn it on.

The control socket parent must already exist with mode 0700. A stale or occupied
socket is refused; it is never unlinked to admit a second owner. After its own
normal shutdown, the helper removes only its own socket inode.

An interactive gateway accepts `link` and `revoke`. For a service, run
`wabi-project-helper control SOCKET link` in a private terminal. Connection
codes are never printed through a redirected control CLI. `status` reports only
a fixed consent refusal reason and time; `revoke` affects this gateway's links.
Do not use either linking or revocation against production during testing.

OAuth pairing codes, authorization codes, access tokens, refresh tokens and
transactions remain memory-only. Restart revokes them; no session persistence
has been added. Optional `--registered-clients ABSOLUTE_FILE` preserves only
public registrations, with the same issuer/callback/expiry validation. Moving
to a new process requires fresh user consent unless a future separately
approved session migration is designed.

`service/wabi-project-gateway.service` is a user systemd entrypoint with a native
healthcheck. Replace its visible placeholders and review it before enabling it.
A reverse proxy must still publish the configured HTTPS origin, `/mcp`, discovery
routes and namespaced OAuth routes. The helper has no embedded TLS terminator.
The default bind is loopback. `--listen 0.0.0.0` remains available explicitly. An explicit private IPv4
address can bind only an existing private proxy interface. For a native helper
on that interface, `health http://PRIVATE_IP:PORT/health --host PUBLIC_HOST`
checks the fixed health route without sending credentials. Connector/worker
upstream origin restrictions remain HTTPS or exact loopback HTTP.

## Stdio, agent CLI and portable package

```sh
wabi-project-helper mcp --connection /protected/connection.json
codex mcp add wabi-project -- wabi-project-helper mcp --connection /protected/connection.json
wabi-project-helper package https://YOUR-MCP-HOST/mcp /new/plugin-directory
```

There are two ways to connect Codex, and they are different things:

- **Local stdio connector** (the `mcp` lines above). Codex starts the helper on
  its own computer. There is no sign-in; the bot connection file must be on that
  computer.
- **Hosted gateway** (`codex mcp add NAME --url https://YOUR-MCP-HOST/mcp`). The
  bot connection file stays with the gateway. Each person signs in through the
  browser with a one-use code from the operator, and the gateway must run with
  `--loopback-callback http://127.0.0.1/callback`.

Stdio retains all 10 tools; hosted MCP adds `connection_profile` (11 total). With
`--whole-server` there are 18 and 19.
MCP protocol versions, tool descriptions, schemas, annotations, errors, scoped
Project paths, unverified runtime labels and code-link guidance are retained.
Package creation refuses an existing output directory and embeds no credential.

No write is sent twice. One exception is outside this code: the HTTP client inside Node
repeats a request that is answered with status 421. Wabi never sends 421.

The agent commands remain `list-cards`, `list-pages`, `create-card`,
`set-card-status`, `claim-card`, `assign-card`, `create-page`, and `ping`.
Set the same `WABI_PROJECT_URL`, `WABI_PROJECT_CHANNEL_ID` and `WABI_BOT_TOKEN`
variables. Card changes preserve notes/checklists/links and use the read revision.
The helper never accepts estimate changes or retries an uncertain write.

## Optional worker

Use the existing `WABI_PROJECT_URL`, `WABI_PROJECT_CHANNEL_ID`, `WABI_BOT_TOKEN`,
`WABI_AI_PROVIDER_URL`, `WABI_AI_API_KEY`, `WABI_AI_MODEL`, optional
`WABI_AI_MAX_TOKENS`, `WABI_AI_COMPLETION_PATH`, `WABI_AI_REASONING_EFFORT`,
`WABI_WORKER_ID`, and `WABI_WORKER_NAME` variables. A model must be chosen
explicitly. `WABI_AI_PROVIDER_URL` retains the existing OpenRouter default.
The helper never switches providers or models after a failure.

```sh
wabi-project-helper worker --once
# Or poll until SIGINT/SIGTERM:
wabi-project-helper worker
```

`service/wabi-project-worker.service` reads a protected operator-owned environment
file. No setup step creates credentials, grants, worker identities or new OAuth
consent. Saved run steps are included in model history rather than replayed.
Attempt/worker/lease/pending fences are checked both before and after generation.
Cancellation, pause, takeover and addon disable prevent further model work or
step submission. An uncertain step is reloaded from Authority before a possible
failure report; it is never retried. Authority remains the final write fence.

### When Wabi says the AI writes too much

A card or wiki step over the room's limit is answered with 429 and changes nothing.
The worker waits ten seconds and sends the same step again. It does not ask your AI
again for that. When its two minutes with the request are nearly over it lets go of it without
reporting a failure, and the request stays "running" until a project member resumes it. A server without this
limit never sends that answer.

When your bot is marked as paid for by a member, Wabi gives the worker only the
requests that this member made or allowed. A request that is no longer allowed is
paused on the server, and the worker does not call your AI for it again.

### While the server's owner has paused all bots

The server's owner can pause every bot at once. Nothing is deleted, and the bot
key stays the same.

- The connector (`mcp` and `gateway`, for one Project or a whole server) says
  that bots are paused. It does not ask you to check the token.
- The worker prints `{"status":"bots_paused"}` once, keeps running and asks again
  every 30 seconds. `--once` does not wait: it stops with an error.
- After the resume the worker takes the waiting requests by itself, oldest first
  and one at a time in its Project. Each AI call uses the provider key set in
  that worker program.
- A run that was in progress when the pause began stays "running". Nothing else
  in that Project starts until a project member resumes it, cancels it or takes
  it over.
- A worker that was stopped, or an older version that quit at the refusal, has
  to be started again.

## Verification

```sh
cargo +1.93 test --offline --locked
cargo +1.93 build --offline --locked
python3 tests/contracts.py
```

`tests/loopback-vectors.json` lists the option values and return addresses that
must be accepted and refused. The Rust tests, `contracts.py` and the Node gateway
tests (`node --test scripts/tests/wabi-project-plugin.test.mjs`, from the
repository root) read the same file.

Python is a test dependency only. The executable fixture tests use fake local
Authority/provider HTTP services and protected temporary control sockets, without
production credentials or paid model calls. They need permission to listen on
loopback. OAuth expiry/restart cases use Rust unit fixtures. See the separate
verification receipt for exact results and integration constraints.

## Integration and live cutover

This crate is integrated at `helpers/wabi-project/` as an independent workspace.
Keep its own lockfile and target output; do not add it to the root workspace or
link Authority crates.
Replace the documented Node commands with the native commands above. Install
and review the native systemd entrypoints on the operator's host.

Do not stop or replace a running gateway as part of source integration.
Live cutover needs separate authorization, a reviewed reverse-proxy/service
change and fresh OAuth linking because gateway sessions do not survive restart.
Preserve the existing protected connection files and public registration file.

## Local Project registration

This section is about older Wabi versions. Since 22 December 2026 **Connect AI** gives an
invite and no file; see [Connecting an AI to a Project](../../docs/features/AI_CONNECTIONS.md).
To use this helper with a newer version, make the bot and the file by hand as in
[Operator setup](../../docs/features/PROJECT_PLUGIN.md#operator-setup).

Open Connect AI in the Project as the server owner. Pick Codex or Hermes, grant access and download the private JSON. With this version of the helper installed, copy the generated setup command into Bash on the machine running the assistant. It assumes the download is in $HOME/Downloads. Set the full file path if it is elsewhere.

The sync command checks the SHA-256 of the selected download, reads Project cards and wiki with project_brief, saves the connection under ~/.wabi/connections and invokes the selected client's MCP add command. The hash verifies file selection, not publisher identity. A saved file remains if registration fails, so retry with the same download after correcting the client configuration. Remove the downloaded copy after success. Revoking server access does not delete local files or client settings.

Other stdio clients can use the JSON configuration from the connection panel. Keep that connection file in a private, stable location. No service key belongs in a chat prompt. Client registration is separate from the local prototype inbox. It grants Project card and wiki tools only.
