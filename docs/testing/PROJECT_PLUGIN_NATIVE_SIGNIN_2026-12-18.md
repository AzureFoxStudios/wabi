# Command-line client sign-in to the Project gateway — 2026-12-18

This records the opt-in `--loopback-callback` option of the Wabi Project gateway:
what was run, and what was not. The Rust gateway was changed on 18 December 2026
(commit `dcca11b`), the Node gateway on 22 December (commit `f944532`). A first
review that day found faults; the next change corrected them, and the results below
are for the corrected version. When this was written both gateways were candidates in
source; the change is in `main` since 22 December. Nothing was deployed for these tests, and no real Wabi server, account or credential was used.

Setup and limits: [Connect a native client](../features/PROJECT_PLUGIN.md#connect-a-native-client-codex-to-the-hosted-gateway).

## The problem

Codex 0.179.0 returns from its sign-in to `http://127.0.0.1:PORT/callback`, with a
new port each time. Both gateways refused that registration with HTTP 400. An
operator could not list the address either: under an https public URL the gateway
did not start, and it did not say why.

## Automated tests

| Tests | Gateway before the option | Corrected version |
|---|---|---|
| Rust, `cargo test` | 12 passed (before the new tests) | 24 passed |
| Rust, `tests/contracts.py` | 45 of 59 passed; the 14 newer tests failed | 59 passed |
| Node, `wabi-project-plugin.test.mjs` | 16 of 30 passed; the 14 newer tests failed | 30 passed |

- Both gateways read one shared list: 6 return addresses to accept and 74 to
  refuse, 5 option values to accept and 50 to refuse.
- Both gateways were sent the same requests and the same start commands, 1,571
  comparisons in all. Status, headers, bodies and start-up messages agreed. Each
  gateway was also compared with its earlier version without the option, but only for
  requests, not for start-up messages. One refusal at start now prints an extra hint line.
- Node only: a copy of the gateway was broken on purpose in 63 ways, one at a time.
  The tests noticed each one.

Local versions: Linux, Rust 1.93, Node 22.23.5. CI pins Node 22.23.4.

## Corrected after the first review

- **Rust, text that is not UTF-8:** such a start option crashed the gateway, and the
  crash message repeated the typed text. Such text is now read with a replacement
  character, as in Node, and meets the ordinary checks.
- **Rust, control socket left behind:** a stopped gateway sometimes left its control
  socket, about one stop in fifty here, and more often when stopped while starting.
  The next start then failed. The gateway before the option did the same.
- **Node, missing hint line:** an empty value of another option hid the line that
  says what to type instead. Rust already printed it.
- **Tests:** four rules that both gateways followed had no test that would notice a
  break. They have one now.
- **Setup guide:** how to stop a gateway started by hand, the health check line of a
  copied service file, the five minutes that Codex waits, a browser on another
  computer, how sign-ins fill the 32 places, and what `codex mcp remove` leaves
  behind.

## Corrected after the second review

A second review, also on 22 December, found no way around the sign-in rules. It found
four faults around starting, stopping and typed text, corrected in the change after it:

- **Both, busy port:** a start on a port in use failed but left the control socket, so
  the next start failed too. The Node gateway also printed a crash report. Both now
  take the port first.
- **Node, early stop:** a gateway stopped as its control socket appeared left the socket
  behind, 32 times in 40. The stop handlers are now in place before it.
- **Rust, other helper commands:** text that is not UTF-8 was sent or used with a
  replacement character. For example, `agent create-card` saved an altered card. Every
  command except `gateway` now refuses such text and does nothing.
- **Compose example:** it advised a second copy without saying that the copy needs a
  folder with another name. From the same folder, a second env file replaces the
  running gateway. This was read from the names Compose gives; no container was run.

## Corrected after the third review

A third review the same day read that change and found more ways to leave a control
socket, most of them older. Real Codex signed in to both gateways again
during it. Corrected since:

- **Both, closed terminal window:** closing the window of a gateway started by hand left
  the socket. It is now a stop like Ctrl+C. Under `nohup` the gateway keeps running.
- **Node, second stop signal:** a second signal in the first moment of the start left the
  socket.
- **Node, long path:** a control socket path that is too long left a socket under a
  shortened name, and the program never ended.
- **Both, text that is not UTF-8:** a gateway started under an altered name or path. It is
  refused now. The Rust helper no longer refuses to work because of its own folder's name.

With these changes 66 contract tests, 35 Node tests and 24 Rust tests pass. The rules of
the last two reviews were broken on purpose in 17 ways, and the tests noticed each. In 590
stops at random moments, by one to three signals, a closed terminal or Ctrl+C, no socket
was left and no gateway hung.

## Limits that stay

A Node gateway removes its control socket by name. If someone deletes the socket file of
a running gateway by hand and starts a second one on the same path, stopping the first
removes the socket of the second. The Rust gateway checks first and leaves it.

If a sign-in is approved in the last minute of its 15 minutes, and
another client registers before the token is fetched, the sign-in fails and must
be started again. Codex itself gives up after five minutes.

## Real Codex, on 22 December

Codex command-line client 0.179.0, against the Rust and the Node gateway of this
corrected version. Each gateway stood behind a local https pass-through with a throwaway
certificate and used a stand-in Wabi server. `curl` took the place of the browser.

| Step | Rust | Node |
|---|---|---|
| `codex mcp add` without the option: refused, with the message quoted in the setup guide | yes | yes |
| `codex mcp add`, then `codex mcp login` with a new port: signed in | yes | yes |
| `codex mcp login --no-browser`, address pasted, on a gateway without `--callback`: signed in | yes | yes |
| Codex with a fixed `callback_port`: signed in | yes | yes |
| Sign-in requested through `codex app-server`: signed in | yes | yes |
| Codex then listed eleven tools | yes | yes |
| All 32 places taken: `codex mcp login` refused with `Too many pending connections.` | yes | yes |
| After `codex mcp remove`, the token Codex had stored still worked | yes | yes |

With nobody opening the page, `codex mcp login` stopped after 300 seconds with
`timed out waiting for OAuth callback`. This was run against the Rust gateway of
commit `dcca11b`.

## Real browser engine

Headless Chromium 158.0.8127.88 opened the connection page of both gateways on
22 December, sent the form and arrived at `http://127.0.0.1:PORT/callback`. The
program waiting there was a stand-in, not Codex.

Codex and headless Chromium were also run together against both gateways on 22 December.
A script drove the browser; no person took part.

A Node prototype of 18 December had shown why the page needs its own policy header.
With only the web callback in `form-action`, the same browser stopped the return and
showed no message.

## Example service file

The example unit and a copy changed as the setup guide says ran side by side under a
throwaway systemd 255 user manager, cut off from the network. The copy answered on
its own port and survived 25 restarts. With a mistake in its option, systemd
reported the start as failed, and the first service kept running.

## Not run

- The Codex desktop app and the Codex extension for code editors.
- A person at a browser doing the whole sign-in with Codex.
- Firefox and Safari. They may treat an IP address in `form-action` differently.
- A real deployment: a public host name, a reverse proxy or tunnel, a service on a
  real machine, and the container.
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
