# Wabi install / deploy

**Updated:** 2026-11-13

For a first install, [FRESH_INSTALL.md](FRESH_INSTALL.md) is the shorter step-by-step page; this page covers both paths in more detail. What following these pages from a blank machine actually takes, step by step, is measured in [docs/testing/INSTALL_FROM_NOTHING.md](../testing/INSTALL_FROM_NOTHING.md), and `core/crates/wabi-server/tests/install_from_nothing_contract.rs` checks the same journey in CI.

## Mental model

| Piece | Role |
|-------|------|
| `wabi-server` | Only app process. Axum + WabiDB in-process + embedded SPA |
| `.env` | Secrets + config |
| Caddy (optional) | HTTPS / reverse proxy / tunnel front |
| Docker | Optional packaging of the same binary |
| Compose | Optional multi-service glue; **not** the architecture |

No SpacetimeDB. No separate frontend/backend services. Default calling is same TCP/WS as the app (see `docs/NETWORKING.md`).

---

## Preferred: Rust / cargo path

Before you start you need Git, Node.js 22 with npm, Rust through [rustup](https://rustup.rs) (the repository selects its pinned toolchain itself) and a C compiler/linker for your platform (on Debian/Ubuntu, `build-essential` and `pkg-config`). This page does not list exact packages for every platform.

```bash
# 0) Source
git clone https://github.com/AzureFoxStudios/wabi.git
cd wabi

# 1) Frontend for rust_embed (must be static SPA)
cd frontend
npm ci --no-audit --no-fund
sh scripts/fetch-openmoji.sh   # emoji pictures; not in Git
STATIC_BUILD=1 npm run build
cd ../

# 2) Binary
cargo build --locked --release -p wabi-server

# 3) Run. The server creates ./data/wabi-server itself; nothing to create first.
./target/release/wabi-server --data-dir ./data/wabi-server --host 0.0.0.0 --port 3000
```

The server keeps running in that terminal and **prints nothing there**. Its log goes to `./logs/wabi-server.log.<date>` (set `WABI_LOG_DIR` to move it). Stop it with Ctrl+C. Run the checks below from a second terminal. Keeping it running after you log out (a systemd unit or similar) is not covered here yet.

Secrets: first boot generates `<data_dir>/jwt_secret` and `<data_dir>/wabidb/root_key` (mode 0600) if no env var provides them. To manage secrets externally instead, export `WABI_JWT_KEY` (JWT_SECRET is a legacy alias) and `WABIDB_ROOT_KEY` (64 hex chars) — env always wins over the files. **Back the data dir up**, the root key with it: your members' apps know the server by it. Never add or change `WABIDB_ROOT_KEY` on a server that already has data: see [the wrong root key](BACKUP_AND_RECOVERY.md#the-wrong-root-key).

**Check:**
```bash
curl -s http://127.0.0.1:3000/readyz
curl -s http://127.0.0.1:3000/ | grep -qi '<!doctype html' && echo "frontend OK" || echo "frontend MISSING"
```

`/readyz` should answer `{"engine":"ready","status":"ok"}`. If the second check prints `frontend MISSING`, rebuild the frontend with `STATIC_BUILD=1` and then rebuild the binary (the embed is compile-time). Checking only the status code of `/` is not enough: without a frontend build the server still answers `200` with an empty page.

**Create the owner:** open `http://localhost:3000` (or `http://<this machine's address>:3000` from another computer on your network) in a browser. Nine short pages ask who you are, what the place is called, which channels it starts with, who gets in, how long messages stay and which rules there are. Nothing is made before the last press, and the account it makes owns the server. See [Inviting someone](#inviting-someone) for what that choice means.

**Public HTTPS:** point your own Caddy at `127.0.0.1:3000`, with `Caddyfile.example` as the start (change its port 3001 to 3000), start Wabi with `--host 127.0.0.1` so that nobody can go around Caddy, and set `WABI_TRUSTED_PROXIES=127.0.0.1/32`. With Docker, use `Caddyfile.proxy` and `docker-compose.proxy.yml` instead: [FRESH_INSTALL.md](FRESH_INSTALL.md#public-https). A Cloudflare tunnel is optional and the last choice.

---

## Docker (same binary, containerized)

```bash
docker compose up -d --build   # first build compiles frontend + server (~10+ min, cached after)
# optional: turn, sfu, ...; your own domain: docker-compose.proxy.yml
```

Compose prepares fresh bind-mount directory ownership with a short initializer, then runs the Authority as UID/GID 1000. Existing files are not recursively changed.

The image is a multi-stage build (frontend → cargo → runtime), so a fresh clone needs no host toolchain. No `.env` is required: secrets auto-generate into the bind-mounted `./data/wabi-server` on first boot. Set `WABI_JWT_KEY` / `WABIDB_ROOT_KEY` in `.env` only if you manage secrets externally. Default publish: host `3001` → container `3000`.

Dev override: to run a host-built binary instead of the image's, mount it over the baked-in one and restart:

```yaml
volumes:
  - ./target/release/wabi-server:/wabi-server:ro
```

Bare docker without compose is fine:
```bash
docker run --rm -p 3001:3000 \
  -v "$PWD/data/wabi-server:/data" \
  --user 1000:1000 \
  $(docker build -q -f core/crates/wabi-server/Dockerfile .) \
  --data-dir /data --host 0.0.0.0 --port 3000
```
(The contract is: one process, one data dir, zero required secrets.)

---

## Inviting someone

What exists today, plainly:

- **The default is open registration.** With no admission policy saved (a server whose first account was made over the API), or with **Anyone who finds it** chosen in the set-up, anyone who can reach the server's address can create an account without an invitation. Send them the address; they choose **Create account**.
- **Guests (joining without a password).** Since December 2026 (in `main` since 22 December 2026) guests are refused until the owner switches them on in Settings › Admin › Who can join, including on a server that never saved that setting; a server that already saved "allow guests" keeps it. In the set-up the switch for guests only shows with **Anyone who finds it**, and it starts off. Closing guest access signs out guests already inside, so a server that never saved the setting signs out its guests at its first start after the update. In `main` since 24 December 2026 (built 23 December 2026): an admin can no longer switch guests on, only off, unless the owner turns on "Admins can turn guest access on" in the same place (off by default). In versions before that an admin can do both. **After that update** an admin who switches guests off cannot switch them back on without the owner.
- **A guest's place waits a day.** When a guest closes the tab or loses the line, the same device gets back to the same place within 24 hours. With **Keep this place** they set a password and are a member, with the same name and messages, if your join rules let in new members at that moment. Whoever signs out as a guest gives the place up.
- **Invitation links** are made by the owner: in any browser under Settings › Admin › Who can join, except on `localhost`, which nobody else can open, and on the desktop app's hosting screen (`/host`). Both lead to the same list. It shows who a link is for, whether it was opened, who joined with it and until when it works. The owner can copy a link again, give it more time or places, and take it back. A link can also last forever and have no limit: then anybody who gets hold of it can join until you take it back.
- **Invite-only admission** (`auth_policy` mode `invite`) is what the set-up starts with: **People I invite**. **Nobody new for now** refuses every registration, invitations included.
- **An invitation link only opens over HTTPS**, or over plain HTTP on `localhost` or a private LAN address (`10.x`, `172.16–31.x`, `192.168.x`). A friend on the internet therefore needs the server behind HTTPS (see *Public HTTPS* above and [NETWORKING.md](../NETWORKING.md)).

To make a one-use invitation without the desktop app, from a terminal on the server (the password ends up in your shell history; clear it afterwards):

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:3000/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"OWNER_NAME","password":"OWNER_PASSWORD"}' | sed -E 's/.*"accessToken":"([^"]+)".*/\1/')
curl -s -X POST http://127.0.0.1:3000/api/invites \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"expiresInHours":24}'
```

The answer contains `"token":"<64 hex characters>"`. The link to send is `https://<your server>/join#invite=<token>` (or `http://<LAN address>:3000/join#invite=<token>` on a LAN). It works once and for the hours you chose (1 to 8760). Instead of the hours you can say `"forever":true`. `"uses":25` lets in 25 people, `"noLimit":true` any number, and `"for":"Mia"` puts a name into your list.

---

## Updating

1. Read [Upgrades](FRESH_INSTALL.md#9-upgrades), stop the server and make a [backup](BACKUP_AND_RECOVERY.md).
2. `git pull`
3. `docker compose up -d --build wabi-server` builds the page and the server and starts them. A proxy or tunnel in front can stay as it is, unless its own file changed.
4. Look at `/readyz`, sign in and read a room.

---

## Optional extras

| Profile / tool | When |
|----------------|------|
| Caddy (`Caddyfile.proxy` + `docker-compose.proxy.yml`) | Your own domain with HTTPS |
| cloudflared | Optional and last: a public address through Cloudflare |
| coturn / LiveKit | Only if you enable P2P TURN or SFU |

Default voice does **not** need open UDP or Cloudflare.

---

## Public instance hardening

Defaults in this repo are tuned for **trusted / LAN self-hosting**. If you expose
Wabi to the public internet, review these env vars first (all optional, see
`.env.example`):

| Env var | Default | Public-instance guidance |
|---|---|---|
| `WABI_MAX_BODY_SIZE` | 50 GiB | File/transport ceiling in bytes. Ordinary API JSON, auth POST and whiteboard document PUT have a separate 2 MiB ceiling, work in shared documents, sheets and presentations 17 MiB; a smaller operator limit still wins. In `main` since 24 December 2026 (built 23 December 2026) a picture, font or background sent as a form stops at 10 or 25 MB, and everything larger goes to disk while it arrives, so a big file does not take the server's memory. Lower the file ceiling for public instances; 50 GiB suits trusted LAN media backups. |
| `WABI_HTTP_TIMEOUT_SECS` | 30 | API request timeout. A request that brings a file may take longer, as long as at least 256 KB arrive in every such period; downloads and the web app's own files are not limited. 30s is fine publicly; raise it if long API operations matter to you, or if people upload over lines slower than about 9 KB per second. The operator door (`WABI_OPERATOR_PORT`) ignores this setting: its status, reset-owner and revoke-all commands always get 30 seconds. |
| `WABI_RATE_LIMIT_RPS` / `WABI_RATE_LIMIT_BURST` | see `.env.example` | Keep enabled behind a trusted proxy; set `WABI_TRUSTED_PROXIES` so rate limiting sees real client IPs. |
| `WABI_METRICS_PUBLIC` | false (admin-gated) | Leave false on public instances. When false, `/metrics` answers only a server admin's bearer token or `WABI_METRICS_TOKEN`; anyone else gets 401/403. `1`/`true`/`yes` serves it to anyone without auth and logs a warning at startup. |
| `WABI_METRICS_TOKEN` | unset | Scrape secret for Prometheus: send it as `Authorization: Bearer <token>` (in Prometheus, `authorization: { credentials: <token> }` on the scrape job). It opens `/metrics` only, no other route. Use a long random value, e.g. `openssl rand -hex 32`. |

### Built-in limits

These hold on every server since the version of 2 January 2027, most of them a day longer. There is no setting for them. This is the short list; [the security model](../SECURITY-MODEL.md#how-much-one-account-can-write-or-report) has all of them.

| What | Limit |
|---|---|
| Free space on the disk | Files leave a tenth of the disk free, at most 2 GB. When that is reached, the server takes no more files, saves no boards and says so. Chatting goes on |
| Unfinished uploads | 1,000 for each account. One that nobody goes on with is cleared a day after its last bytes, those from before the update too |
| File name | 255 characters |
| Messages | 50 MB an hour for each account, about a hundred thousand short ones. The owner and admins are not counted |
| Wikis, forums, albums, projects and drawings on boards | 20 MB an hour for each account, all together. The owner and admins are not counted |
| Shared documents, sheets and slides | 100 MB an hour for each account. The owner and admins are not counted |
| Open connections | Up to 10,000, and up to 1,000 from one address on the internet; fewer where the system lets a program open few files. A home network or a proxy in `WABI_TRUSTED_PROXIES` has no share of its own |
| Live connections of one account | 100 |
| One live event without a WebSocket | 3 MB for a member, 100 kB for guests. A proxy in front has to let that through, see [Networking](../NETWORKING.md) |

Whoever reaches a limit for writing, files or connections is in the server's log once an hour: `limit reached: …`. If that happens to people who do nothing unusual, [tell us](https://github.com/AzureFoxStudios/wabi/issues).

`/health`, `/livez` and `/readyz` stay public for load balancers and the compose
health check. They return only status, service name, role, version and a
timestamp (`/health`), or a status and engine-ready flag (`/livez`, `/readyz`;
a 503 from `/readyz` also carries the engine's error text). No user, channel or
message data. `/metrics` itself carries only server-wide
counters (request count, request latency histogram, socket gauge, uptime),
labelled by `service` and `le`, with nothing per user or per conversation.

Also standard: run behind HTTPS (`Caddyfile.proxy` with `docker-compose.proxy.yml`; a Cloudflare tunnel is optional), keep
`PLUGINS_ENABLED=false` unless you need plugins, and back up `data/`
(see pitfalls #7).

---

## Common pitfalls

1. **`STATIC_BUILD=1` is required for the frontend build.** If you run `npm run build` without it, SvelteKit uses `adapter-node` and emits `handler.js`/`server/` — **no `index.html`**. The Rust binary embeds the frontend via `rust_embed` at compile time, so it needs the static `index.html`. `/health` and `/` still return 200, but `/` is an empty page with no HTML. Fix: `cd frontend && STATIC_BUILD=1 npm run build`, then rebuild the binary.

2. **First account is the owner.** The first user registered becomes the server admin/owner. Use a strong password. Don't create throwaway accounts first.

3. **Investigate an engine-lock error before touching locks.** Stop the service and confirm that no other Wabi process or container is using the same data directory. **Never delete `data/wabi-server/wabidb/.lock`**: the engine holds an OS lock on that file, so a leftover file is not a stale lock and the next start reacquires it; deleting it can let a second writer in. Only a legacy root `data/wabi-server/.lock` may be removed, and only after confirming every old Wabi process is stopped. Follow [Backup and Recovery](BACKUP_AND_RECOVERY.md#restore-onto-a-clean-authority).

4. **Investigate repeated login/session-expired redirects.** Stale credentials are one possible cause; verify server readiness and the sign-in response before assuming the cause. Use the app's sign-out/re-authentication path when available. Avoid clearing all site data as a first step: browser-local notes and other local documents may have no server backup. Preserve/export local work before any browser-storage reset.

5. **`TURN_HMAC_KEY` is required when the turn profile runs.** The coturn entrypoint refuses to start without it (compose no longer fails interpolation for everyone else). Generate one: `openssl rand -base64 32`. `scripts/launch.sh` and `scripts/setup-forWindows.ps1` write it for you (older versions wrote `TURN_SHARED_SECRET`, which nothing reads). The bundled coturn refuses to relay to private, internal, loopback, link-local and multicast addresses; you can reopen chosen private addresses (10.x, 172.16-31.x, 192.168.x, 100.64-127.x, or fc00::/7) with `TURN_ALLOWED_PEER_IPS`, and any other value stops coturn; see [TURN_SETUP.md](TURN_SETUP.md#where-the-relay-may-send-traffic).

6. **Some proxies and tunnels drop WebSocket upgrades.** Caddy passes them on. If your app disconnects immediately behind another one, look for its WebSocket setting first, or set `transports: ['websocket', 'polling']` in the socket.io client. See `docs/NETWORKING.md`.

7. **Back up the data dir — it holds the database and the root key.** `data/wabi-server/wabidb/root_key` (made at the first start) is what your members' apps know the server by, and it cannot be made again ([what happens without it](BACKUP_AND_RECOVERY.md#the-wrong-root-key)). The whole `data/` directory is the backup unit.

8. **Stale scripts in this repo are removed.** `scripts/setup.sh` and `docker-compose.bun.yml` are gone. The canonical paths are `docker-compose.yml` + optional `.env` (Docker) or bare cargo.

## Stale docs

- `DEPLOYMENT_READY.md`, much of the old `DEPLOYMENT.md` — STDB-era; prefer this file + `docker-compose.yml` header + `docs/NETWORKING.md`.
