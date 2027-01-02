# Tailcat Private Access — plan + Phase 1 spike results

**Date:** 2026-09-01
**Status:** SHIPPED — v1 + follow-ups landed (commit `69fb8d1`), deployed to Tim 2026-09-02 (binary sha `3f21da7f2a54e3d9`, verified healthy + public). Cross-NAT punch measured ironin→Tim (results below). Operator guide: `docs/features/PRIVATE_ACCESS_GUIDE.md`.
**Upstream:** [tailscale/tailcat](https://github.com/tailscale/tailcat) — pinned **v0.4.0** (tag `ce6fedc`, signed; note v0.3.0 release notes say "recommend updating for security reasons" — upstream is churning fast, 4 releases in 2 days; re-pin deliberately before any deploy)

## Goal

Family/friend instances reach a home-hosted wabi-server through Tailcat's
token-dialed WireGuard pipes — "networking without having to network."
Public/community instances are untouched. Full design rationale lives in the
approved plan (setup posture, per-member keys, event-sourced hot config,
cognitive-friction ON toggle, localhost-only services).

## Settled design decisions

1. **Informed default-on at private posture** — setup wizard asks "who is this
   server for?"; private → listener on + one legibility screen; public → off.
2. **Per-member keys, no shared tokens** — client keypairs, pubkey registered
   against the Wabi account, `--allow nodekey:…` pinning on the listener.
   Revoking, blocking or registering a key restarts the listener: only that device is refused, but
   every open tunnel drops for a moment (rarely twice).
3. **Event-sourced hot config** (mesh env-var pattern explicitly rejected) —
   settings as domain events → projections → live push; every change audited
   and one-event reversible. In-memory projection maps only; no postcard
   record changes.
4. **Three-tier change latency** — instant (keys/audience/monitoring);
   listener-subprocess bounce (ports/services; wabi-server uptime never
   affected); full restart never required. Decisions persist; listener
   auto-respawns on boot.
5. **Toggle ceremony is cognitive** — ON = plain-language confirm, applies
   live; OFF = instant kill-switch.
6. **Transport-only** — pipe grants reachability, never membership; Wabi auth
   always gates.
7. **Service-entry schema** `{name, localhost target, audience}`; v1 exposes
   only wabi-server itself; **beyond-localhost targets are a rejected
   direction** (tailcat `serve exit-node` exists — we will not use it).

**Members only (owner's answer 13, 2026-12-11; built on the branch in `f9c7749`, `ae78dad` and
`92ddd7b`, not merged or deployed).** "Per-member keys" means registered members and staff:
guests and bots get 403 from key registration (`POST /api/addons/tailcat/keys`) and from
`/connect`, so those two routes tell them nothing, neither whether the pipe is on nor its address.
`GET /api/addons` and `GET /api/addons/tailcat` still show any signed-in user, guests and bots
included, whether private access is on (never the address or port). The listener's `--allow`
list leaves off every key whose owner is a guest, a bot or an account that no longer exists,
including keys registered before the rule, using the account check `AppState::new` installs.
Blocked devices still come from all keys, so a block holds whoever holds the device. An owner
whose account cannot be read is left off and checked again after a bounded delay. Since
`e989145` (answer P1) the same check also leaves off the keys of server-banned and switched-off
accounts, never the owner's, and takes them back when that ends; since `0071936`
(audit branch) it runs again as soon as a server ban or its lift is saved. `keys.json` is
never rewritten for this: refused keys stay in it until an admin forgets them. One catch: the
desktop app uses one fixed key per computer, and a key another account already holds cannot be
registered again (409 `DEVICE_KEY_HELD` since `06910fd`, answer P2: "Ask the server owner or an
admin to forget the old key"; before that it was 400 "Device key belongs to another member"), so a guest who later registers as a member gets a new
account and cannot register the same computer until an admin forgets the old guest key (admins
outrank guests, so they can). This decides who gets a way in; it is not a privacy promise — the
pipe stays transport only (decision 6).

**Bans (answer P1 (a); built in `0071936` on the audit branch, not merged into `main` or
deployed).** A server ban or a switched-off account keeps that person's devices off the tunnel until
it ends; a channel ban or a timeout does not. The owner is never cut off, also when the owner's
account or `keys.json` cannot be read. Design:
`docs/plans/2026-12-22-private-access-bans-and-call-helpers.md`.

## Phase 1 spike — what was verified (2026-09-01, all PASS)

Setup: tailcat v0.4.0 static linux/amd64; wabi-server (release build) on
`127.0.0.1:3101` with isolated data dir; `tailcat serve 3101`; standalone
`tailcat socks --listen=127.0.0.1:1080 <addr>`; curl via `socks5h`.

| # | Check | Result |
|---|-------|--------|
| 1 | Address/token model | `tc…` blob captured via `TAILCAT_ADDR_FILE`; `--json` emits `{"listenAddr":…}` (machine-readable for the addon) |
| 2 | NAT traversal mechanics | `tailcat ping --until-direct`: first pong via DERP relay (region 304 Tokyo, 278 ms), then **direct path** (420 µs). Bootstrap→direct upgrade works. ⚠️ same-host test — real cross-network punch still worth one manual spot-check (phone hotspot) |
| 3 | HTTP through pipe | `/api/public/auth-policy` JSON ✓; SPA index 200 (23 KB, 9 ms) |
| 4 | Auth through pipe | guest create ✓ (JWT), register ✓, login ✓ |
| 5 | **127.0.0.1 collapse — CONFIRMED** | `tailcat serve` proxies to `localhost:<same port>`; all pipe clients appear as `127.0.0.1`. Guest creations 1–5 succeeded, #6 → 403 "Guest creation rate limit exceeded" (5/hour/IP). A 6-member family would exhaust the cap on evening one. **Phase 2 must tag pipe ingress** (see below) |
| 6 | Socket.io through pipe | engine.io polling handshake ✓ (sid issued, websocket upgrade offered); **websocket upgrade ✓** (`HTTP/1.1 101 Switching Protocols` with valid `sec-websocket-accept`) |
| 7 | wabidb-relay call transport | Code-verified: `callingWabidb.ts` rides the **main socket.io session** (`socket.emit('join-wabidb-call')`; comment in file: "socket.io, bypassing CGNAT without STUN/TURN"). Covered by #6. p2p WebRTC media is *not* expected to traverse SOCKS — the transport fallback chain handles this |
| 8 | Upload through pipe | 2.1 MB PNG multipart → `POST /api/upload-background-image` → 200 + stored URL (0.04 s direct path) |

### Ingress-tagging design constraint discovered

`tailcat serve <port>` forwards to **the same port on localhost** — there is no
distinct local port to distinguish pipe traffic from loopback traffic. Phase 2
options: (a) tiny local forwarder inserted between tailcat and wabi-server that
adds a `X-Wabi-Pipe: 1` header (then `ConnectInfo`-keyed policies need the
header factored into the rate-limit key), or (b) bind a second internal
wabi-server listener. Prefer (a): smaller blast radius, one code path.

### Spike caveats

- All tests ran on one host (direct path is degenerate — real WAN numbers TBD;
  DERP relay throughput when punch fails is the number to watch, and public
  DERP is rate-limited upstream).
- DERP auto-selected Tokyo (region 304) — region selection is upstream's;
  self-hosted `derper` remains the documented answer for reliability.
- Rate-limit keying on `ConnectInfo` is a *server-wide* pattern; the tagging
  fix must not break the existing per-IP limits for public instances.

## Phase 2 — v1 build (next)

Per approved plan: addon crate `core/addons/tailcat/backend` (Lore external-
binary pattern, runtime-gated), event-sourced settings + projections, admin
routes `/addons/tailcat/*`, ingress tagging, setup-wizard posture preset,
Tauri connection profile + per-member keys, docs (`docs/NETWORKING.md`,
`docs-history branch: 02-deployment`, derper guidance), integration + unit tests.

Explicitly out of scope: browser/WASM, CallTransportAdapter, mesh, Headscale,
beyond-localhost services, public-path integration.

## Phase 2 build record (2026-09-01, same day)

**Status: v1 LANDED and E2E-verified with the real tailcat v0.4.0 binary.**

### What shipped

| Piece | Where |
|---|---|
| Addon crate (manager, subprocess lifecycle, crash-loop backoff, addr capture) | `core/addons/tailcat/backend/src/lib.rs` |
| Tagging forwarder (loopback hyper proxy, WS tunneling, unforgeable pipe-auth token) | `core/addons/tailcat/backend/src/forwarder.rs` |
| Persistence + audit (settings.json / keys.json / audit.jsonl, atomic writes) | `core/addons/tailcat/backend/src/store.rs` |
| Server wiring (AppState, main init, addons catalog, `/api/addons/tailcat/*`) | `core/crates/wabi-server/src/api/tailcat.rs`, `state.rs`, `main.rs`, `api/addons.rs` |
| Pipe-aware rate-limit keying (fixes the collapse) | `core/crates/wabi-server/src/api/auth.rs` `handle_guest` |
| Admin panel + member connection card + API client | `frontend/src/lib/components/admin/TailcatPanel.svelte`, `frontend/src/lib/components/settings/TailcatConnectionCard.svelte`, `frontend/src/lib/api/tailcat.ts` |
| Tauri client commands | `src-tauri/src/tailcat.rs` |

### Deliberate deviations from the plan wording (documented decisions)

1. **Settings are file+audit backed, not wabidb event-sourced.** The codebase's own sibling
   feature (auth policy → `admin_policies.json`) uses exactly this pattern for instance-local
   operational settings; event-sourcing them would add postcard-record/dual-decode risk
   (golden rule 5) for data that never replicates or replays. All required properties hold:
   hot-apply, persisted, append-only audit (who/what/when), one-step reversible.
2. **Admin panel instead of setup-wizard posture question.** The repo has no first-run wizard
   (setup = first account claims ownership). The informed-default/legibility contract ships as
   the admin panel's confirm dialog + status surface; a wizard callout is a follow-up.
3. **Tailcat binary via PATH / `WABI_TAILCAT_BINARY`** — Tauri sidecar bundling is the
   packaging follow-up (noted in the Hermes handoff).

### E2E results (real binary, fresh instance)

- Enable contract: no-confirm → 400; `{"confirm":true}` → listener up, address captured.
- Key registration: pubkey reaches the listener `--allow` list after a ~2s bounce; revocation
  removes it. Clients dial the **pipe port** (`server_port + 1`, now returned by `/connect`).
- HTTP + **websocket 101** through the full addon path (socks → tailcat → tagging forwarder →
  server): verified.
- **Collapse fix verified live:** 7/7 guest creations through the pipe succeed (spike baseline:
  5 then 403).
- Kill-switch: `running:false` immediately; listener process confirmed dead.

### Bugs the E2E caught that mocks missed (both now regression-guarded)

1. **Flag order**: tailcat rejects `--allow` *after* the port arg (parses it as a service name
   and exits). Manager now emits flags-first; the mock binary enforces the rule so the
   integration test fails on any regression.
2. **Forwarder path double-slash**: `http://host:port/` + `/api/...` → `//api/...` → 404s.
   Fixed; forwarder unit test now asserts path preservation.

### Test inventory

- `wabi-tailcat` unit: 4 (store round-trips, audit tail, forwarder header injection + path).
- `wabi-server` integration `tailcat_private_access_contract`: 3 (lifecycle+allow-list+audit+
  persistence with hardened mock; rate-limit keying incl. spoof rejection; HTTP admin gating +
  member connect).
- Full existing suites still green (147 server lib tests + all contract tests); `bun run check`
  0 errors.

### Follow-ups (2026-09-02 pass — all landed except the physical spot-check)

1. **Tauri sidecar bundling** — DONE. `externalBin: ["binaries/tailcat"]` in tauri.conf.json;
   `scripts/fetch-tailcat-sidecar.sh` installs the pinned release for the current target triple;
   resolution order env `WABI_TAILCAT_BINARY` → resource-dir sidecar → PATH. NOTE: `cargo
   check`/`tauri build` in src-tauri now requires the sidecar present (run the fetch script once
   per machine).
2. **Webview traffic routing** — DONE and SMOKE-VERIFIED (2026-09-02, live server):
   `src-tauri/src/tailcat_proxy.rs` local HTTP/WS forwarder dialing through the tailcat SOCKS
   tunnel (reqwest socks5h → `server.tailcat:<pipePort>`). `src-tauri/examples/proxy_smoke.rs`
   proves the chain end-to-end (auth-policy 200 + engine.io sid through reqwest → forwarder →
   socks → pipe → server). Gotcha found: reqwest with `default-features = false` breaks ALL
   SOCKS proxying (`enforce_http` never disabled on the TLS-less connector path) — keep default
   features on.
   `tailcat_connect` now takes `{address, pipePort}` and returns `{socksPort, proxyPort}`; the
   connection card switches the app's server URL to `http://127.0.0.1:<proxyPort>` via the
   existing `setConfiguredServerUrl` (survives the Tauri-webview localhost rules —
   `tauri.localhost` is allowlisted in serverUrl.ts) and restores the previous URL on
   disconnect. Websockets bridge via reqwest `Response::upgrade()`; socket.io degrades to
   polling on its own if an upgrade ever fails.
3. **Setup callout** — DONE. `TailcatCallout.svelte` on the admin overview suggests enabling
   when the feature is off AND the binary is present; dismissible, never re-nags.
4. **Self-hosted derper** — DONE. `WABI_TAILCAT_DERPMAP_URL` env → listener `--derpmap-url`
   flag (flag-order contract respected); guide at
   `docs/deployment/DERP_SELF_HOST_GUIDE.md`.
5. **Cross-NAT punch spot-check** — RECIPE BELOW; requires a physical second network, so it
   stays open until someone runs it.

### An invitation with a key of its own (1 January 2027, server half)

Private access wanted an account before it let a device in, so a new friend in another home could
not join over it. Now an invitation can bring a key. Rules 11 and 12 of
`.claude/skills/wabi-tailcat-access/SKILL.md` say how it works and what must stay true.

Measured with the real program (0.4.0) between two homes, over a relay:

- Without `--key` the listener's address changes at every start, so every new device and every
  restart shut out whoever had the address. With a saved key it stays the same.
- A running client never came back after the listener started again (watched for over 4 minutes);
  a new one was in after 1.4 to 4.3 seconds. The app has to notice and dial anew.
- Two listeners side by side work: each client key reaches its own listener and only its one port.
- A listener takes about 25 MB of memory.
- The whole way with the real server, host and friend in two homes: an invitation is made in 0.3 s, the
  friend is in with their own device after 8.5 to 9.7 s. After another new device, or after the
  server was off, a client that dials anew is back in about 6 s, with the same address.
- A client contacts the server before it listens. Dialled in the first moments after the door opened, that
  contact can get lost, and the program does not repeat it: dial again after a few seconds.

After this update the address of an existing server changes once more. Then it stays as long as the
saved key and the relay setting stay. The desktop app asks the server for the address, so it needs
another way there to get the new one; somebody who only comes over private access gets it from the host.

A server that stops says goodbye: it closes the members' connections and waits 150 ms before it ends
the listener. In five short breaks between two homes the friend had the host's next line 1 to 7
seconds after it was written. Without the goodbye it took 25 to 35, because their app only noticed
after 27. A crash or a power cut still takes that long.

Known limits:

- On Windows a command line holds 32,767 characters, and the list of devices travels in it. So a server
  takes 400 devices there and 1,600 elsewhere, ten for each account and five new ones an hour for each.
- New devices go in together: two restarts for them are at least 20 seconds apart. Somebody who joins right
  after somebody else waits up to that long before their own computer is let in. A device that is taken
  away is out at once.
- A member who has not signed in yet shares one request count with the others who have not.
- The first start of each listener writes its key. A live backup that runs in that moment finds its
  list of files changed, ends with an error and has to be started again. It happens twice in the life
  of a server.

### The app's half (1 January 2027)

**The owner.** When somebody switched private access off in Admin, the page says before the press that an
invitation switches it on again. `host_invite` with `anywhere` (`src-tauri/src/hosting/mod.rs`) makes a key pair, switches private
access on and asks for an invitation with the public half. The private half goes into the message
and nowhere else: `wabi://join#invite=…&door=…&at=…&key=…` (`frontend/src/lib/hostInvites.ts`). Without a way
out of the house the invitation still works in the Wi-Fi, and the page says so. "Only me" holds
private access shut too (`WABI_TAILCAT_HOLD`), so a place still starts shut.

A place is open to nobody, to other houses only (`away`: the listener stays on 127.0.0.1, right for a
café), or to the Wi-Fi and other houses (`lan`). Whoever ticks "Open by itself when Wabi starts" gets `away`
with the next start of the app, never the Wi-Fi: a file `opens-by-itself` beside `host.json` names the
place it was ticked for. Nothing starts the app itself when the computer starts.

**The friend.** `/join` opens the way with the invitation's key (`tailcat_visit`), makes the account,
registers a key this computer made for this place alone and changes over to it
(`frontend/src/lib/hosting/fromAfar.ts`). The invitation's key stands in a file until the program listens,
because the program takes it no other way. The place is written down (`tailcat_keep`) once it has named,
over the new way, the address that stands in the invitation. Until then it is a visit, and the list of
servers and every sign-in stay as they were. The page says that the place is new on this computer, or
that another one with its name is in the list already.

**Afterwards.** The place is kept under a local port (`tailcat_places.json`), because the app keeps
sign-in, drafts and settings under the address. When the app opens with that address it connects
first (`tailcat_open`). While it is connected, `keep` in `src-tauri/src/tailcat.rs` asks for the server after
a connection broke off or after a silent minute, and dials anew when nobody answers.

One tunnel at a time, and the newest wish wins (`TailcatState::change`): what is being opened makes way at
once, and the program belongs to its tunnel from its first moment, so nothing is left running after a
change, a stop or the end of the app, also when the app is killed. A place's port is taken for good, connected or not: no other place ever
gets it. A list of places that is damaged is put aside (`tailcat_places.damaged.json`), not written over.

An invitation's way in lasts as long as the page somebody joins on. Once the place has said the members' address, a try
that fails is made again there, never over the invitation: that way ended with the change-over.

Limits: one such place at a time in an app (the list of servers says that the others wait), computers only, and a second account of the same place
on the same computer is refused (`DEVICE_KEY_HELD`).

### Cross-NAT punch results (2026-09-02, ironin → Tim — REAL second network)

Throwaway allow-listed listener on Tim (v0.4.0, port 13001, no production exposure); client =
ironin (containerized sandbox NAT — a harder-than-typical client).

| Measurement | Result |
|---|---|
| `ping --until-direct` ×10 | 1/10 upgraded to **direct** (Tim's public socket 203.0.113.10) within the 10s budget; 9/10 served via **DERP(tok) relay** |
| Single 60s-budget run | stayed relayed for all 58 pongs |
| Cold full connection (socks + HTTP GET) | ~0.8 s through relay |
| Throughput, RELAYED (10 MB, DERP(tok)) | **~390 KB/s (≈3.1 Mbps)** — chat-class traffic is fine; big uploads work but slowly |
| Data integrity through tunnel | HTTP 200, full 10 MB, no corruption |

Interpretation: the pipe ALWAYS works (relay fallback is the floor), and punching to a
public-IP server can be immediate — but this client's NAT mostly kept it relayed, which is the
expected hard-client behavior. A typical home laptop should punch more often. Conclusions:

1. The design's assumption holds — relay is a viable floor, direct is the bonus.
2. Operators who need relay throughput/reliability should self-host derper (guide exists).
3. The phone-hotspot/CGNAT spot-check (original recipe below) remains the one untested client
   profile — optional final confirmation, not a blocker.

### Cross-NAT punch spot-check recipe (needs a real second network)

1. Home host: run wabi-server with `WABI_TAILCAT_BINARY` set; admin enable; note the `tc…` code.
2. Second network (phone hotspot + laptop with the desktop build or just the tailcat CLI):
   `tailcat ping --until-direct <code>` — expect `via DERP(...)` first, then a direct `via
   <ip>:<port>` pong within a few seconds. Record how often it stays relayed across ~10 tries.
3. Full app check through the connection card (register key → connect → chat, live events,
   upload). If media calls fall back to relay, confirm chat/socket.io still flow.
4. If punch fails BOTH directions on your ISP pair, that's the case for a self-hosted derper
   (guide above) — not a Wabi bug.

## Reproduction (spike)

```bash
# server side
wabi-server --host 127.0.0.1 --port 3101 --data-dir <isolated-dir>
TAILCAT_ADDR_FILE=addr.txt tailcat serve --json 3101
# client side
tailcat socks --listen=127.0.0.1:1080 "$(cat addr.txt)"
curl --proxy socks5h://127.0.0.1:1080 http://server.tailcat:3101/api/public/auth-policy
tailcat ping --until-direct "$(cat addr.txt)"
```
