# Running Wabi without Cloudflare

Status: built, on the branch only (22 December 2026); written before the code and corrected after one review. It covers the ten `cf-`
tasks in `docs/audits/evidence/2026-12-authz/results/round8-build-order.json` and the
owner's answers C1 to C4. Nothing here touches the owner's live server, and
`Caddyfile.tunnel` is never edited.

## 1. What a host gets

In the order the guides show it (the owner's answer to C3):

1. **Own address and a reverse proxy.** `Caddyfile.proxy` and `docker-compose.proxy.yml`
   put a Caddy container in front of Wabi. Caddy gets the HTTPS certificate. Wabi's own
   port is then open on `127.0.0.1` only. `WABI_FRONT_DOOR=proxy` makes `launch.sh` use it.
2. **A small rented relay.** A guide, `docs/deployment/RELAY_VPS_WIREGUARD.md`: the same
   Caddyfile runs on the rented machine and reaches home through WireGuard.
3. **Private access** (Tailcat or a private VPN), where a closed group fits.
4. **Cloudflare tunnel**, last and optional. A public quick tunnel starts only when it is
   named. A tunnel user can opt in to real visitor addresses with
   `docker-compose.tunnel-edge.yml`.

## 2. Whose word the server takes for a visitor's address

Sign-in limits and address bans count per visitor address. The server believes
`X-Forwarded-For` only from an address in `WABI_TRUSTED_PROXIES`.

- Each new compose file has its own small network with **fixed addresses** for every
  container on it, and trusts exactly one: that file's Caddy, as a `/32`.
- Fixed for every container, not only for Caddy: Docker hands out free addresses in
  turn. Without a fixed one, the server itself can be given Caddy's address while Caddy
  is stopped, and then Caddy cannot start.
- One setting moves the whole network, `WABI_EDGE_PREFIX` (the first three numbers). The
  plan had a subnet setting and a proxy address setting. Two settings can disagree, and
  then either Compose stops or the wrong address is trusted.
- Caddy throws away any `X-Forwarded-For` a visitor sends and writes its own, because the
  Caddyfile names no `trusted_proxies`.
- A `WABI_TRUSTED_PROXIES` the operator wrote in `.env` still wins.

## 3. The port must stay shut

`docker-compose.yml` publishes 3001 on every network interface, and stays that way. The
extra file replaces that with `127.0.0.1` (`ports: !override`). Three ways this could
open again, and what is done:

| How | What is done |
|---|---|
| An older Compose does not know `!override` and ignores it | `launch.sh` and `deploy-clean.sh` read the finished configuration and stop before starting anything when the server's port is open beyond `127.0.0.1` |
| `deploy-clean.sh` uses only the base file | It reads the front door from `.env` (it never writes there) and adds the same file |
| Someone types plain `docker compose up -d` | The guides and `launch.sh` give two lines for `.env`, `COMPOSE_FILE` and `COMPOSE_PROFILES`, that make the plain command right |

## 4. The switch in launch.sh

- `WABI_FRONT_DOOR` is `proxy` or `direct`. Missing or empty means direct: as today, and
  nothing is written. Any other value, or a line that can be read in more than one way,
  stops the script before it writes or starts anything. That is the stricter side: going
  on would open the port.
- `COMPOSE_FILE` in `.env` naming `docker-compose.proxy.yml` counts as `proxy`.
- `proxy` needs a domain: `WABI_PROXY_DOMAIN`, or else `WABI_DOMAIN`. Two different ones
  stop the script.
- `FRONT_DOOR` and `PROXY_DOMAIN` in `wabi.config` win over `.env`, like its other keys.
  A shell value that disagrees with the file stops the script.
- The choice is saved in `.env`, so the next run and `deploy-clean.sh` see it.
- The rules live in `scripts/lib/front-door.sh`, shared by both scripts.

`--reconfigure` writes `.env` again. New: it first saves the old
file as `.env.bak-<UTC time>` and says so, for `frontend/.env` too, and carries the front
door lines over. It also carries over `WABI_PORT_OUT` with its
`WABI_TRUSTED_PROXIES`; losing those would open a port the operator had shut. And it carries
over `WABIDB_ROOT_KEY` and `WABI_JWT_KEY`: without the first the server refuses to start on
its own data (found by the independent review). Since 25 December 2026 it carries over every other line
that the script does not write itself as well, and a missing `frontend/.env` no longer makes it write `.env` again.

## 5. Google STUN

New set-ups write `VITE_ENABLE_GOOGLE_STUN=false`. A value already in `frontend/.env`
stays, and both scripts say in plain words when it is `true`.

## 6. Settings

| Setting | Missing | Unreadable |
|---|---|---|
| `WABI_FRONT_DOOR` | direct, as today | the scripts stop |
| `WABI_PROXY_DOMAIN` | Compose and `launch.sh` refuse the proxy set-up and say why | `launch.sh` stops |
| `WABI_EDGE_PREFIX`, `WABI_TUNNEL_EDGE_PREFIX` | a built-in private range | Compose or Docker refuses it |
| `WABI_PROXY_LOCAL_PORT` | 3001 | Compose refuses it |

## 7. What is not built

The Windows set-up script gets the STUN change only; the two `.env` lines above make the
command it prints use the proxy. No Wabi tool moves a server off a tunnel; a guide says
how to do it by hand. The set-up offers no protection against floods.
