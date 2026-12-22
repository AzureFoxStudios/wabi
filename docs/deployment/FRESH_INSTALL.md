# Fresh Install

**Status:** canonical clean single-Authority install  
**Updated:** 2026-09-15

Start with one boring Wabi Authority on localhost. Do **not** begin by enabling old mesh/STDB settings, experimental replication, tunnels, or every optional media helper at once.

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

Create the first/owner account.

## 2. Verify the Authority before adding anything else

```bash
curl -f http://localhost:3001/livez
curl -f http://localhost:3001/readyz
```

- `/livez` — process liveness.
- `/readyz` — stronger application readiness; use this before declaring the server healthy.

Also verify a real client flow: log in, open/create a channel, send/read representative content, and reload.

If the Authority is not ready locally, adding a tunnel, TURN server, or second machine only makes debugging harder.

## 3. Understand your data before exposing the server

The default host state lives under:

- `data/wabi-server/` — WabiDB and persisted core secrets;
- `data/wabi-server/uploads/` — default uploaded files;
- `uploads/` — the separate mounted location used when `WABI_UPLOADS_DIR=/app/uploads` is explicitly configured;
- `plugins/` — runtime plugins, if you use them.

Before the server becomes important, read [BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md) and take a baseline stopped-server backup.

The WabiDB root key is part of the recovery boundary. Do not lose it or casually replace it.

## 4. Optional explicit configuration

If you want to manage secrets/settings yourself:

```bash
cp .env.example .env
```

Review the example and set only the values you actually need.

Do not copy old STDB/mesh environment blocks from historical deployment notes into a new WabiDB install.

In particular:

- do not enable legacy `WABI_MESH_ENABLED` as a path to HA;
- do not set WabiDB peer replication merely because you want a backup;
- experimental replication requires an explicit experimental gate by design;
- keep plugin mode disabled if you do not need runtime plugins.

## 5. Choose one access path

Only after localhost works, choose how users will reach the Authority.

### LAN / private VPN

Simplest for trusted/local groups. Use LAN, WireGuard, Tailscale/Headscale, or equivalent.

### Public HTTPS

Put Caddy/nginx/Traefik or another TLS reverse proxy in front of Wabi. A public origin should use HTTPS.

Behind a proxy, rate limiting and address bans see the real client only if you do both of these:

1. The proxy sets `X-Forwarded-For` on every request it relays. Caddy does this by default; nginx does not, so add `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`.
2. Wabi knows the proxy: set `WABI_TRUSTED_PROXIES` to the address the proxy connects from and restart Wabi. For a proxy on the same host that reaches Wabi over `127.0.0.1`, that is `WABI_TRUSTED_PROXIES=127.0.0.1/32`. Write the part after the slash: Wabi ignores a plain `127.0.0.1` without a message.

Without the second step Wabi ignores the header. All visitors then share one rate limit, and a ban of one visitor's address has no effect. `X-Real-IP` alone does not help: Wabi does not use it for this. List only proxies you run.

The break-glass `/api/operator` routes are refused (403) on the main port whatever the proxy sends; they are served only on the operator port on `127.0.0.1` (`WABI_OPERATOR_PORT`, default 3091, opened only when `WABI_OPERATOR_SECRET` is set). Do not proxy or forward that port (see `docs/SECURITY-MODEL.md` §7).

### Cloudflare Tunnel

Optional convenience profile; not required by Wabi.

Quick tunnel example:

```bash
docker compose --profile tunnel --profile tunnel-quick up -d
```

Named tunnel example after setting `CLOUDFLARE_TUNNEL_TOKEN`:

```bash
docker compose --profile tunnel --profile tunnel-named up -d
```

### Tailcat private access

Optional private-access transport for supported desktop/Tauri clients. Enable it intentionally after the normal server is healthy. It grants reachability, not Wabi membership.

See [../features/PRIVATE_ACCESS_GUIDE.md](../features/PRIVATE_ACCESS_GUIDE.md).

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
- WabiDB peer replication and warm standby are not production HA today;
- automatic Authority election/failover is not enabled.

Read [../architecture/SERVER_MESH_PLAN.md](../architecture/SERVER_MESH_PLAN.md) and [../PROJECT_STATUS.md](../PROJECT_STATUS.md) before touching these paths.

## 9. Upgrades

Before a meaningful upgrade:

1. take a stopped-server backup;
2. record the current Wabi commit/release;
3. upgrade/build;
4. verify `/livez` and `/readyz`;
5. log in and prove representative reads/writes;
6. only then clean up the pre-upgrade backup.

Do not assume a green process-liveness check means WabiDB application/replay is healthy; readiness is the stronger gate.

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
