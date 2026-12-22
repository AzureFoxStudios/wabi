# Command-line client sign-in to the Project gateway — 2026-12-18

This records the opt-in `--loopback-callback` option of the Wabi Project gateway:
what was run, and what was not. The Rust gateway was changed on 18 December 2026
(commit `dcca11b`), the Node gateway on 22 December, in the change that adds this
file. Both are candidates in source. Nothing was deployed, and no real Wabi server,
account or credential was used.

Setup and limits: [Connect a native client](../features/PROJECT_PLUGIN.md#connect-a-native-client-codex-to-the-hosted-gateway).

## The problem

Codex 0.179.0 returns from its sign-in to `http://127.0.0.1:PORT/callback`, with a
new port each time. Both gateways refused that registration with HTTP 400. An
operator could not list the address either: under an https public URL the gateway
did not start, and it did not say why.

## Automated tests

| Tests | Earlier gateway | This change |
|---|---|---|
| Rust, `cargo test` | 12 passed (before the new tests) | 24 passed |
| Rust, `tests/contracts.py` | 45 of 54 passed; the 9 new-behaviour tests failed | 54 passed |
| Node, `wabi-project-plugin.test.mjs` | 16 of 27 passed; the 11 new-behaviour tests failed | 27 passed |

- Both gateways read one shared list: 6 return addresses to accept and 70 to
  refuse, 5 option values to accept and 45 to refuse.
- Both gateways were sent the same requests and the same start commands, 1,470
  comparisons in all. Status, headers, bodies and start-up messages agreed. This
  includes each gateway against its earlier version without the option.
- Node only: 28 rules were broken on purpose in a copy, one at a time. The tests
  noticed each one.

Local versions: Linux, Rust 1.93, Node 22.23.5. CI pins Node 22.23.4.

## Real Codex, on 22 December

Codex command-line client 0.179.0, against the Rust and the Node gateway of this
change. Each gateway stood behind a local https pass-through with a throwaway
certificate and used a stand-in Wabi server. `curl` took the place of the browser.

| Step | Rust | Node |
|---|---|---|
| `codex mcp add` without the option: refused, with the message quoted in the setup guide | yes | yes |
| `codex mcp add`, then `codex mcp login` with a new port: signed in | yes | yes |
| `codex mcp login --no-browser`, address pasted, on a gateway without `--callback`: signed in | yes | yes |
| Codex with a fixed `callback_port`: signed in | yes | yes |
| Sign-in requested through `codex app-server`: signed in | yes | yes |
| Codex then listed eleven tools | yes | yes |

## Real browser engine

Headless Chromium 158.0.8127.88 opened the connection page of both gateways on
22 December, sent the form and arrived at `http://127.0.0.1:PORT/callback`. The
program waiting there was a stand-in, not Codex.

A Node prototype of 18 December had shown why the page needs its own policy header.
With only the web callback in `form-action`, the same browser stopped the return and
showed no message.

## Not run

- The Codex desktop app and the Codex extension for code editors.
- Codex and a browser together, or a person doing the whole sign-in.
- Firefox and Safari. They may treat an IP address in `form-action` differently.
- A real deployment: a public host name, a reverse proxy or tunnel, the systemd
  service and the container.
- A forwarded port between two computers.
- macOS and Windows.
- A real client that stays signed in for hours. The tests move the clock instead.
- `cargo clippy` and `rustfmt`, which were not installed.
- The changed CI workflow, before this change was pushed.
- An independent security review of this version.

## Follow-ups, not part of this change

- Return addresses with `localhost` or `[::1]`, which some other clients use.
- The registration of VS Code, which names two addresses.
- Client-id metadata documents.
- The return site on the consent page of web sign-ins.
- A log line or status entry for a refused registration.
- A separate kind of connection code for programs on the user's own computer.
- Detection of a refresh token that is used twice.
- The Node gateway answers 500 when `/revoke` has no `client_id`.
- Other small differences between the Rust and the Node gateway that existed before.
