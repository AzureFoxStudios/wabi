---
name: wabi-tailcat-access
description: Use when changing Tailcat private access (core/addons/tailcat), pipe ingress tagging, member keys, /api/addons/tailcat routes or the Tauri tailcat client.
---

# Wabi Tailcat private access

Family/friend instances reach a home-hosted wabi-server through tailcat's userspace WireGuard
pipes. Canonical design + spike/E2E evidence: `docs/plans/2026-09-01-tailcat-private-access.md`.
Host-specific ops handoff record: `docs/deployment/HERMES_TAILCAT_HANDOFF.md` in the branch `docs-archive`.
Maturity: see `docs/PROJECT_STATUS.md` (first-time invitation enrollment: the server has its half, the apps do not use it yet).

## Architecture (one paragraph)

`core/addons/tailcat/backend` (`wabi-tailcat`, unconditionally compiled like mesh, runtime-gated)
manages a `tailcat serve --json --allow=... <pipe_port>` subprocess plus a **loopback tagging
forwarder** on `pipe_port` (default `server_port + 1`) that proxies to the real server port and
injects `x-wabi-pipe-auth` (startup-generated secret) + `x-wabi-pipe-client` headers. State lives
in `<data_dir>/tailcat/{settings.json,keys.json,audit.jsonl,invitations.json,*.private.json}` — file-backed like
`admin_policies.json`, deliberately NOT wabidb-event-sourced (instance-local ops settings; avoids
postcard-record dual-decode risk). Registered members and staff (not guests or bots) register
per-device client pubkeys against their Wabi account (`POST /api/addons/tailcat/keys`); the
listener allow-lists those keys whose owner passes the account check (hard rule 8). Tauri commands
(`src-tauri/src/tailcat.rs`) do genkey/printpub/socks on the desktop side.

## Hard rules

1. **The pipe is transport, never auth.** Wabi auth always gates membership. No exceptions.
2. **Flags before positional args** when spawning tailcat (`serve --json --allow=... <port>`);
   the mock in the integration test enforces this — keep it enforced.
3. **Ingress tagging is the rate-limit contract**: `handle_guest` keys on
   `rate_limit_key()` (validated token → `pipe:<client addr>`, else peer IP). Any new per-IP
   policy must use the same helper or pipe members collapse into one 127.0.0.1 bucket.
4. **Change latency tiers are a contract**: keys/audience = instant; ports = subprocess bounce
   only; **nothing ever requires a wabi-server restart**. Decisions persist; listener
   auto-respawns on boot (`main.rs` → `state.tailcat.init()`).
5. **ON = cognitive friction** (`{"confirm":true}` required); **OFF = instant kill-switch**.
6. **Beyond-localhost service targets are a rejected direction** (tailcat's `exit-node` exists;
   we do not use it).
7. Clients dial the **pipe port** (`server.tailcat:<pipePort>` from `/connect`), not the public
   server port.
8. **Private access is for registered members only** (owner's answer 13, 2026-12-11). Rule 11
   lets somebody with an invitation as far as making an account, and no further. Key
   registration (`POST /keys`) and `/connect` answer 403 to guests and bots (and to a switched-off
   or missing account), before anything is stored or read; an account whose row cannot be read is
   refused with a server error (500) instead, so those two routes tell a refused caller neither `enabled`, `registered`,
   the address nor `pipePort`. `GET /api/addons` and `GET /api/addons/tailcat` still show any
   signed-in user, guests and bots included, whether private access is on (never the address or
   port). The listener's `--allow` list leaves off every key whose owner is a guest, a bot
   or an account that no longer exists, keys registered before the rule included, using the
   check `AppState::new` installs (`set_key_owner_check`; the same check also leaves off banned
   and switched-off accounts except the owner's, answer P1, `e989145`; rule 9 says when it runs). Blocked devices still come from ALL keys, whoever
   holds them, so the check never loosens a block. A key owner whose account cannot be read is
   left off too, except the server owner (answer N8 (a)); the listener starts with the rest and re-checks after 30 s, doubling up to
   5 min. When no key can be accepted and some owner was unreadable, the listener stays off,
   `lastError` says "Could not check the account for N device keys" (`69e3add`), and the
   monitor's own spawn backoff (at most 30 s) retries. `keys.json` is never rewritten for this; refused keys stay in it, and the admin key
   views carry an HTTP-only `ownerAccess` field saying why (`member`, `guest`, `bot`,
   `no_account`, `unknown`, `banned`, `inactive`); the admin panel shows it, and shows any value it does not know as unknown. A key another account
   holds gets 409 `DEVICE_KEY_HELD` (answer P2, `06910fd`), one text whoever holds it. This is about who gets a way in,
   not a privacy promise: the pipe is transport only (rule 1).

9. **A server ban cuts private access while it lasts** (answer P1 (a); in
   `main` since 24 December 2026). While an account is banned from the server or switched off,
   its devices are off the list; when the ban is lifted they come back without registering again,
   unless blocked or forgotten. A channel ban, a timeout or an IP ban does not count. The server
   owner's devices are never cut off this way.
   - `refresh_private_access` (`api/tailcat.rs`) asks for a re-check as soon as a server ban or its
     lift is saved, before the sign-out step, so it also runs when that step fails. A move of the
     server ownership calls it too, because the owner is exempt.
   - Any new path that deletes a registered account, switches one off or on, or makes an existing
     account a bot must call `refresh_private_access`. None exists today.
   - Re-checks run one at a time. The listener restarts only if the list changed; a restart drops
     every open tunnel for a moment. A re-check that lands while the listener is already
     restarting can restart it once more.
   - keys.json and the ban list are never rewritten for this.
   - A ban that runs out, or a hand edit of the ban list, does not ask for a re-check. Only a hand
     edit can give a server ban an end time, and the list is read at start. The end is seen at the
     next re-check or listener start. Whether that should change is open question N4.
10. **An unreadable keys.json is not an empty one.** The owner's devices as last seen in it stay on
    (blocks included), everybody else's leave, the server tries again, and every key change is
    refused, so the blocks in the file are not overwritten. After a start with an unreadable file
    nobody's devices are known. A row or file that breaks while the listener runs is noticed at the
    next re-check; opening the admin view asks for one when it shows an unknown account or an
    unreadable file. `/connect` answers 500 to a member while the file cannot be read, and gives the
    owner the address.
11. **An invitation can bring its own key, for a door of its own** (`invited.rs`, server half).
    - `POST /api/invites` takes `doorKey`, the public half of a pair made where the invitation is
      made, and answers `door: {address, port}`. The private half travels in the message only. It
      never reaches the server, a log or a URL that is sent anywhere.
    - That door is a second `tailcat serve` with its own key, port and token. Its `--allow` list has
      invitations' keys only, the members' list never has one, and `POST /keys` refuses one. So an
      invitation never restarts the members' listener. The app switches private access on
      before every one, so switching on what runs already restarts nothing; neither does a device
      that registers once more. Invitations do restart each other's.
    - It lets through the exact paths of `joining_only` and answers 403 to every other. Add a path
      only if somebody without an account needs it to join. Registration there always needs an
      invitation, and staff cannot sign in there.
    - The key ends with its invitation (time up, taken back, maker no longer owner). Once used it
      goes on for an hour. Once the new member has asked `/connect` through the members' door, two
      minutes are left. A device that is registered, or even let in, is not enough: if the answer
      with the members' address got lost, this key is the only way to ask again. Ending it at the
      sign-up would cut off the answer that says they are in.
    - A list that cannot be read shuts the door, shows in `invitedError`, and is read again with
      growing pauses. It is never taken for "no invitations".
12. **Both listeners keep their address**: each has a saved key (`door.private.json`,
    `invited.private.json`, made once with `genkey --fixed-region`). Without `--key` the program
    takes a new address at every start, and whoever had the old one is shut out for good. These
    files are secrets and belong in backups. Another `WABI_TAILCAT_DERPMAP_URL` means another key.
    A damaged one is never replaced by itself: a new key shuts everybody out, so a person decides.
    A running client does not come back by itself after the listener started again: it has to dial
    anew. So open connections are closed right before (`hang_up`), and the client notices at once.
    `shutdown` does the same and waits a moment (`GOODBYE`): a listener that is killed first leaves
    every member waiting for half a minute.
13. **`WABI_TAILCAT_HOLD=1` keeps private access shut after a start** although it is switched on. The
    desktop app sets it while the owner lets nobody in: a place starts shut.
14. **New devices are counted and taken in together** (`register_key`). One account has room for ten
    computers and gets five new ones an hour; all devices together have to fit into one command line
    (`DEVICES_IN_ALL`). Restarts for new devices are at least `GATHER` (20 s) apart, and whoever comes
    meanwhile goes in with the next one. `/connect` gives a member no address until the running list
    has all of their allowed keys. Everything that takes a device away restarts at once (`rebounce`).
    Blocked devices and those of refused accounts take no room, and the last quarter is for accounts
    that have no device here yet (`ROOM_FOR_MORE`). When some of them are allowed again and it gets too
    many, the list stops at `DEVICES_IN_ALL`: the server owner's devices first, then the oldest.
    `lastError` says how many wait outside.
15. **A taken-back invitation stays taken back** (`InviteDoor::end`): the mark is in the door's own list, so
    it also holds when the server's list of invitations no longer knows the invitation. It counts
    before "used" and before the time. When the server gets another owner, every key on the list ends,
    also the used ones (`end_all`), and the door hears of it at once, also when the handover then fails.
    A key that leaves the list stays known (`gone`), so it never becomes
    a device.
16. **The forwarder's local port belongs to this server on `127.0.0.1` and on `::1`** (`on_this_computer`).
    The program hands over to `localhost` and tries `::1` first. A taken port is refused. On a computer
    without `::1` the one address is enough. Names of other proxies (`X-Forwarded-For` and its like) are
    taken off every request that comes through. When a door shuts, its port changes or the server stops, the
    forwarder first turns everybody away, then the program ends, and only then the port is let go
    (the two steps of `run_gated`'s `shutdown`).
17. **Everybody who comes through private access is counted for themselves** in the request limits
    (`rate_limit.rs`): the door for invitations, and each signed-in member. Members who are not signed in
    share one count with each other, never with the owner at the computer.
18. **Both listeners live exactly as long as the server** (`tied.rs`), whether it stops, crashes or is
    killed: a parent-death signal on Linux, a job on Windows, a small shell on a pipe on Mac. Start a
    listener only through `Tied::start`. On Linux one thread starts all of them, because the signal
    follows the thread. At its start the server also ends whatever else serves from its own folder
    (`end_leftovers`; on Windows the job is enough).

## Where things are

- Manager/subprocess/backoff/addr-capture: `core/addons/tailcat/backend/src/lib.rs`
- Forwarder (hyper, WS tunneling, token injection): `.../src/forwarder.rs`
- Persistence/audit: `.../src/store.rs`
- Starting and ending the program: `.../src/tied.rs`
- The door for invitations: `.../src/invited.rs`; which invitations open it:
  `core/crates/wabi-server/src/invite_door.rs`
- Routes: `core/crates/wabi-server/src/api/tailcat.rs` (admin-gated via `admin_auth`;
  registered members self-register keys, guests and bots get 403; `/connect` is members-only; it
  gives the address only while the pipe is on and the member holds an allowed, accepted key, and
  says the address of the door for invitations, so an app can tell that it came to the same server)
- Account check for keys: `private_access_standing` in `api/tailcat.rs`, installed in
  `AppState::new` (`state.rs`)
- Rate-limit keying: `core/crates/wabi-server/src/api/auth.rs` (`handle_guest`) and `rate_limit.rs`
- Frontend: `frontend/src/lib/api/tailcat.ts`, admin `TailcatPanel.svelte` (Infrastructure page),
  member `TailcatConnectionCard.svelte` (Settings → Privacy & security)
- Tests: `wabi-tailcat` unit tests, `wabi-server` integration
  `tests/tailcat_private_access_contract.rs` (hardened mock binary),
  `tests/tailcat_owner_filter_contract.rs` (which keys reach the listener),
  `tests/tailcat_ban_cutoff_contract.rs` (bans, lifts and unreadable files on a running listener),
  `tests/invite_from_anywhere_contract.rs` (joining with an invitation's key)

## Desktop client (Tauri) specifics

- Binary resolution: `WABI_TAILCAT_BINARY` env → bundled sidecar (`src-tauri/binaries/tailcat-<triple>`,
  fetched by `scripts/fetch-tailcat-sidecar.sh`, required for src-tauri builds) → PATH.
- `tailcat_connect {address, pipePort}` runs the SOCKS tunnel + local forwarder
  (`tailcat_proxy.rs`) and returns `{proxyPort}`; the frontend switches the server URL
  to `http://127.0.0.1:<proxyPort>` via `setConfiguredServerUrl` (works because `tauri.localhost`
  is allowlisted in `serverUrl.ts`) and restores the prior URL on disconnect.
- That address wants a key per connection. `frontend/src/lib/tunnelDoor.ts` adds it to every
  request as it leaves the page and takes it off what the page reads; native code uses
  `TailcatState::key_header`. The rest of the app keeps the plain address: never put the key in a
  server URL, a setting, a link or a log. `tunnelDoor.guard.test.ts` names a way to load that the
  module does not cover. `tailcat_access.json` (this computer) opens the door to other programs;
  anything but a plain `true` is closed. Host, Origin and foreign-page checks hold in both
  positions. The SOCKS port is not covered. Check with `scripts/desktop-tunnel-door-smoke.mjs`.
  Design: `docs/plans/2026-12-23-desktop-tunnel-gate.md`.
- The program picks its own local port for every dial and tells a small helper, which only passes that on
  and holds the program's life: both end with the app, also when the app is killed. `Way` in
  `tailcat_proxy.rs` asks nothing over a line whose program has ended, and answers 502 instead.
- Every place somebody joined with an invitation has a key of its own (`place-<hash>.private.json`, named
  after the address in the invitation), so no place can tell from the key where else this computer
  goes. The card in the settings keeps the one key of the computer (`client-default`).
- **A new place is kept only once it has proved to be the one of the invitation**
  (`frontend/src/lib/hosting/fromAfar.ts`): `tailcat_connect` with `invited` keeps nothing and counts as a
  visit; asked over the new way, with the new account, `/connect` has to name the address that stands
  in the invitation; only then `tailcat_keep` writes the place down, and only then an old sign-in
  under that port may end. Keep this order.
- Self-hosted DERP: set `WABI_TAILCAT_DERPMAP_URL` server-side (passed as `--derpmap-url`).

## Measured cross-NAT baseline (2026-09-02, <dev-host>→<host>)

Relay floor ALWAYS works (~390 KB/s via DERP(tok), ~0.8s cold connect); direct punch happened
1/10 within the 10s `--until-direct` budget from a containerized-NAT client to a public-IP
server. Do not promise "always direct" — relay is the floor, derper self-hosting is the
reliability lever.

## Gotcha: reqwest + SOCKS

`tailcat_proxy.rs`'s reqwest client MUST keep default features ON (TLS). With
`default-features = false` (no `__tls`), reqwest's plain-HTTP connector path never sets
`enforce_http(false)` on its inner HttpConnector, so EVERY SOCKS proxy dial fails with
`invalid URL, scheme is not http` (reqwest 0.13.3, hyper-util enforce_http). TLS never actually
runs — the tailcat target is plain http — but the feature must be present for the connector to be
built correctly. Verified live in the 2026-09-02 client-path smoke.

## Changing this area

- Run: `cargo test -p wabi-tailcat -p wabi-server` and `cd frontend && bun run check`.
- Upstream tailcat is v0.x with **no API/CLI stability promises** — re-pin deliberately and
  re-run the real-binary E2E (reproduction commands in the plan doc) after any version bump.
- `WABI_TAILCAT_BINARY` env overrides the binary path (PATH default).
