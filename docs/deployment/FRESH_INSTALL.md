# Fresh Install

**Status:** canonical clean single-Authority install  
**Updated:** 2026-12-31

Start with one boring Wabi Authority on localhost. Do **not** begin by enabling old mesh/STDB settings, tunnels, or every optional media helper at once.

WabiDB is embedded in `wabi-server`; there is no SpacetimeDB service in the normal stack.

## Prerequisites

Recommended path:

- Git
- Docker with Compose support, or Podman + Compose

For source/native development, also install the repository's pinned Rust toolchain and frontend tooling.

## 1. Clone and start

```bash
git clone https://github.com/AzureFoxStudios/wabi.git
cd wabi
docker compose up -d --build
```

The default Compose stack runs a short `wabi-storage-init` job to prepare the owners of the mounted directories, then starts `wabi-server` as UID/GID 1000. The initializer does not recursively change existing community files. The core services use standard `Z` mounts; no Podman-only `U` mount option is required for the Authority. Optional helpers have separate acceptance gates.

You do **not** need to create `.env` just to boot a local server. When not supplied through the environment, first boot generates/persists required server secrets under `./data/wabi-server`.

Open:

```text
http://localhost:3001
```

Create the first account. It owns the server. The same screens ask who may join and how long rooms keep messages: 24 hours unless you choose something else.

On a rented server do this before anybody else can: put `WABI_PORT_OUT=127.0.0.1:3001` into `.env` before the first start, run `ssh -L 3001:localhost:3001 you@your-server` on your own computer and open the address above there.

## 2. Verify the Authority before adding anything else

```bash
curl -f http://localhost:3001/livez
curl -f http://localhost:3001/readyz
```

- `/livez` — process liveness.
- `/readyz` — stronger application readiness; use this before declaring the server healthy.

Also verify a real client flow: log in, open/create a channel, send/read representative content, and reload.

If the Authority is not ready locally, adding a tunnel, TURN server, or second machine only makes debugging harder.

Now make recovery codes in Admin › People (the first-time set-up offers it too) and keep them away from this computer: they are the way back in after a [lost password](BACKUP_AND_RECOVERY.md#lost-password-of-the-owner).

## 3. Understand your data before exposing the server

The default host state lives under:

- `data/wabi-server/` — WabiDB and persisted core secrets;
- `data/wabi-server/uploads/` — default uploaded files;
- `uploads/` — the separate mounted location used when `WABI_UPLOADS_DIR=/app/uploads` is explicitly configured.

Before the server becomes important, read [BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md) and take a baseline stopped-server backup.

The WabiDB root key belongs in every backup. Do not lose or replace it: the apps of your members know this server by it.

## 4. Optional explicit configuration

If you want to manage secrets/settings yourself:

```bash
cp .env.example .env
```

Review the example and set only the values you actually need.

Do not copy old STDB/mesh environment blocks from historical deployment notes into a new WabiDB install.

In particular:

- do not enable legacy `WABI_MESH_ENABLED` as a path to HA;
- make [backups](BACKUP_AND_RECOVERY.md); Wabi does not copy its database to a second server.

## 5. Choose one access path

Only after localhost works, choose how users will reach the Authority.

### LAN / private VPN

Simplest for trusted/local groups. Use LAN, WireGuard, Tailscale/Headscale, or equivalent.

### Public HTTPS

The first choice for a server on the internet. New, in `main` since 24 December 2026: tried on one Linux
machine with a locally made certificate, not yet with a real domain.

Wabi runs behind its own Caddy, which gets the HTTPS certificate by itself. You need:

- a **domain** (it costs a yearly fee) whose `A` record points at your public address;
- ports **80** and **443** forwarded on your router to this machine (TCP, and UDP 443 for
  faster connections);
- an internet line with a public address of its own. If the address your router shows for
  the internet differs from what `curl https://api.ipify.org` prints, your provider shares
  one address among customers (CGNAT), and you need the relay below.

Your home address is then public: anybody can look it up from your domain. If it changes now
and then, use a dynamic DNS service.

1. Put your domain in `.env`, in the Wabi folder:

   ```dotenv
   WABI_PROXY_DOMAIN=wabi.example
   COMPOSE_FILE=docker-compose.yml:docker-compose.proxy.yml
   COMPOSE_PROFILES=proxy
   ```

   The last two lines make every plain `docker compose` command use the proxy. Without
   them, `docker compose up -d` would open port 3001 to everybody again. (Docker on Windows
   without WSL: write `;` instead of `:`.)
2. Start it. In full, the command is
   `docker compose -f docker-compose.yml -f docker-compose.proxy.yml --profile proxy up -d`;
   with the lines above this is enough:

   ```bash
   docker compose up -d
   docker compose ps
   ```

   `wabi-server` must show `127.0.0.1:3001` and no `0.0.0.0`. If it shows `0.0.0.0:3001`,
   your Docker Compose is older than 2.24.4: update it, or add `WABI_PORT_OUT=127.0.0.1:3001`
   to `.env`.
3. Open `https://wabi.example`. The first visit can take a minute. If it does not work, read
   `docker compose logs caddy-proxy`. When it says it cannot get a certificate, the domain
   does not point here yet, or port 80 or 443 does not reach this machine.
4. Check that visitors are told apart. On a phone on mobile data, type a wrong password for a
   made-up name six times, until it says to wait. Type the same name and a wrong password once
   on another connection: it must say the password is wrong, not that you have to wait. Do
   not ban any address before this works: when Wabi sees everybody as one address, that ban
   locks everybody out, you included.

With `scripts/launch.sh` instead: put `WABI_FRONT_DOOR=proxy` and `WABI_PROXY_DOMAIN` in
`.env` (or `FRONT_DOOR=proxy` and `DOMAIN` in `wabi.config`) and run `bash scripts/launch.sh`.
It keeps the choice, also with `--reconfigure`, and stops before starting anything if port
3001 would be open to everybody. `scripts/deploy-clean.sh` follows the same lines. When
`frontend/.env` does not exist yet, `launch.sh` writes only that file and does not write
your `.env` again. Only `--reconfigure`, or a missing or empty `.env`, makes it write `.env` again. Then it
saves your old file as `.env.bak-<time>`, keeps every line that it does not write itself, and names
what it kept, wrote anew or could not keep. Lines that it does write, such as
`FRONTEND_URL`, `PUBLIC_URL`, `PLUGINS_ENABLED`, `SFU_PROVIDER`, `LIVEKIT_URL` and
`WEBHOOK_ALLOWED_HOSTS`, it sets from your domain and `wabi.config`, or else back to the default,
also when you had filled them in by hand. The old values are in the copy.

If step 4 fails, something hides the visitors before Caddy sees them. Docker does that when it
runs without root rights, in Docker Desktop on Windows and Mac, and for visitors over IPv6 on
a Docker network without IPv6 (so make no `AAAA` record unless you know it works). These cases
are from general knowledge and were not tried here.

If Docker says the network overlaps another one, set `WABI_EDGE_PREFIX` in `.env`, as
`.env.example` explains. After you change `Caddyfile.proxy`, or after an update that changes
it, run `docker compose up -d --force-recreate caddy-proxy`. Caddy keeps its certificate and
its private key in `data/caddy`.

**Your own proxy instead** (a Caddy already on the machine: `Caddyfile.example`; nginx,
Traefik or another): rate limiting and address bans see the real client only if you do all of
these.

1. The proxy sets `X-Forwarded-For` on every request it relays. Caddy does this by default; nginx does not, so add `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`.
2. Nobody can go around the proxy: `WABI_PORT_OUT=127.0.0.1:3001` in `.env` when it runs on this machine.
3. Wabi knows the proxy: set `WABI_TRUSTED_PROXIES` to the address the proxy connects from, with `/32` behind it, and restart Wabi. For Wabi without Docker and a proxy on the same machine, that is `127.0.0.1/32`. For Wabi in Docker it is an address of Docker's own network. After a sign-in through the proxy, Wabi's log names it: `docker compose exec wabi-server sh -c 'grep -h "Sign-ins arrive" /app/logs/*'`.

Without the third step Wabi ignores the header. All visitors then share one rate limit, only ten people an hour can sign up and five guests can come in, and a ban of that one address bans everybody (but the owner, since 23 December 2026, in `main` since 24 December). `X-Real-IP` alone does not help: Wabi does not use it for this. List only proxies you run, never a whole network.

The break-glass `/api/operator` routes are refused (403) on the main port whatever the proxy sends; they are served only on the operator port on `127.0.0.1` (`WABI_OPERATOR_PORT`, default 3091, opened only when `WABI_OPERATOR_SECRET` is set). Do not proxy or forward that port (see `docs/SECURITY-MODEL.md` §7).

### A small rented relay

The second choice: for a home server behind CGNAT, or when you do not want your home address
in public DNS. It costs money every month. See
[RELAY_VPS_WIREGUARD.md](RELAY_VPS_WIREGUARD.md).

### Tailcat private access

Optional private-access transport for supported desktop/Tauri clients. Enable it intentionally after the normal server is healthy. It grants reachability, not Wabi membership.

See [../features/PRIVATE_ACCESS_GUIDE.md](../features/PRIVATE_ACCESS_GUIDE.md).

### Cloudflare Tunnel

The last choice, and optional. Cloudflare then stands between you and your visitors and can
read what browsers send, except what the app itself encrypts.

Named tunnel, after setting `CLOUDFLARE_TUNNEL_TOKEN`:

```bash
docker compose --profile tunnel --profile tunnel-named up -d
```

Quick tunnel, for testing only. It puts your server on a public address that anybody can open:

```bash
docker compose --profile tunnel --profile tunnel-quick up -d caddy-tunnel cloudflared-quick
```

**Changed on 22 December 2026:** the quick tunnel starts only when `tunnel-quick` is named.
Before, `--profile tunnel` alone started one as well. If you used that command to get a quick
tunnel, use the one above. Named tunnels and `scripts/launch.sh` work as before.

Behind the plain tunnel Wabi sees every visitor as one address, so rate limits and address
bans cannot tell visitors apart. The optional `docker-compose.tunnel-edge.yml` repairs that;
its header says how. It has not been tried with a real tunnel.

For the full decision tree, see [../NETWORKING.md](../NETWORKING.md).

## 6. Optional call/media helpers

Do not run every media service by default.

**Setup invariant:** adding scalable calls must not turn Wabi into a manual media-stack assembly project. The reference media backend and any future replacement must have a one-command operator path through Wabi's normal packaging. It is acceptable for that command to start multiple containers internally; it is not acceptable to require an ordinary administrator to compile SFU workers, hand-author ICE configuration, manually wire TURN, or depend on a Wabi-operated SaaS account.

See [../architecture/MEDIA_BACKEND_AND_CERTIFICATION.md](../architecture/MEDIA_BACKEND_AND_CERTIFICATION.md) for the provider-neutral media contract, CGNAT model, certification gates, and the LiveKit 1.x / candidate generation-2 strategy.

### coturn

If your selected call/WebRTC path needs TURN, set the required TURN configuration and start the profile:

```bash
docker compose --profile turn up -d
```

See [TURN_SETUP.md](TURN_SETUP.md).

### LiveKit SFU

Only enable the `sfu` profile when you intentionally configure that path. LiveKit is the planned Wabi 1.x reference SFU once the integration satisfies the media certification gates; it is not a required hosted service.

### Future mediasoup-rust backend

mediasoup-rust is a candidate for a later media architecture generation, not a shipped fresh-install requirement. If adopted, Wabi must package its Rust controller and mediasoup worker so the simple operator path remains one command. Advanced operators may still expose lower-level configuration deliberately.

### SRT media gateway

Only enable the `srt-gateway` profile when that media-ingest workflow is needed.

## 7. Another independent Wabi community

Run another independent Authority with its own data directory/domain/secrets. Do **not** connect databases just because one client will display both servers.

The client multi-server model is not federation. See [../architecture/WABI_MULTI_SERVER_ARCHITECTURE.md](../architecture/WABI_MULTI_SERVER_ARCHITECTURE.md).

## 8. Multi-node deployment of one community — advanced/experimental

Do not make “second machine” step three of a fresh install.

The current safe boundary is:

- one Authority owns state;
- scoped helper/media nodes may be added where documented;
- the experimental Anchor is stateless and does not become another Authority;
- there is no second server that takes over: for a dead computer there are [backups](BACKUP_AND_RECOVERY.md).

Read [../architecture/SERVER_MESH_PLAN.md](../architecture/SERVER_MESH_PLAN.md) and [../PROJECT_STATUS.md](../PROJECT_STATUS.md) before touching these paths.

## 9. Upgrades

Before a meaningful upgrade:

1. tell everyone who is on the server (below);
2. take a stopped-server backup;
3. record the current Wabi commit/release;
4. upgrade/build;
5. verify `/livez` and `/readyz`;
6. log in and prove representative reads/writes;
7. only then clean up the pre-upgrade backup.

A green liveness check does not mean that the database is healthy; readiness is the stronger gate.

### Before you stop the server

People then see a bar with the two times, and AIs hear them with their next answer, so nobody starts
something long. Two ways, both only announce and stop nothing:

- **In the app:** as the owner, Server Center › Diagnostics › Before an update.
- **On the machine**, for a script, with `WABI_OPERATOR_SECRET` set in the server's settings:

  ```bash
  # Down in 2 minutes, back within 5 minutes after that. Returns when the 2 minutes are over.
  WABI_ENV_FILE=/path/to/your/.env scripts/going-down.sh 2 5
  # Not today after all:
  WABI_ENV_FILE=/path/to/your/.env scripts/going-down.sh cancel
  ```

  In Docker the operator door listens inside the container, so the script cannot reach it. Send it from there:

  ```bash
  docker exec wabi-server sh -c 'wget -qO- --header "x-operator-secret: $WABI_OPERATOR_SECRET" --header "content-type: application/json" --post-data "{\"inSeconds\":120,\"forSeconds\":300}" http://127.0.0.1:3091/api/operator/downtime'
  ```

  Take it back in the app. The line was tried against a server without a container, not in Docker.

Name a time you can keep: count the backup in, not only the restart. The notice is gone when the server has
started again, or at the time it named. A version from before this change does not know it, so the first update to a
version with it goes without.

## Minimal mental model

For the first deployment, this is enough:

```text
Docker/Podman
   └─ wabi-server (Authority)
       ├─ embedded frontend
       ├─ API + realtime
       ├─ WabiDB
       └─ filesystem uploads
```

Everything else is optional or advanced. Get this healthy first.

## Repeat the disposable container gate

After building a candidate image, maintainers can run:

```bash
node scripts/authority-compose-smoke.mjs --runtime docker --image wabi-candidate:ci
# Or use a locally built image with --runtime podman.
```

This uses the canonical core Compose services in a unique temporary project with fresh bind mounts, no operator `.env` and loopback-only publication. It checks storage initialization, embedded HTML/assets, first-owner registration and message/session persistence after container restart. It removes only its own containers and keeps disposable evidence. Local Podman evidence does not certify a Docker daemon or an independent host; CI runs the Docker variant.

Existing deployments retain their data paths. Do not switch the configured upload directory, container UID mapping or container engine over an existing installation without a stopped backup and a migration rehearsal. In particular, image-directory ownership cannot repair unrelated host files hidden by a bind mount.
