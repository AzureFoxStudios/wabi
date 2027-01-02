# Wabi Networking Model

**Status:** living operator document  
**Updated:** 2026-12-22

Wabi is a self-hosted tool, not a required SaaS. Keep three separate questions separate:

1. **Reachability:** how does a client reach its Wabi Authority?
2. **Media:** which path carries voice/video/screenshare for this deployment/session?
3. **Topology:** is this one Authority plus optional helpers, or experimental multi-node work?

A tunnel, a VPN, a relay and an Anchor solve different problems. Do not call all of them “mesh.”

## 1. The normal deployment

The canonical production shape today is one **Authority**:

```text
client ── HTTPS/Socket.IO/WebSocket ──► Authority (wabi-server + WabiDB)
                                           │
                                           ├─ uploads
                                           └─ optional scoped helpers
```

The Authority owns the community's accounts, permissions, durable state, and canonical realtime decisions.

A user may save/switch among multiple independent Wabi servers in the client. That is a **multi-server client**, not federation. Independent Authorities do not share identities or community state.

## 2. Reachability choices

Start with localhost/LAN. Add only what the deployment needs.

For a home server that people reach from the internet, in this order:

1. **Your own address and a reverse proxy.** The simplest, and nobody stands between you
   and your visitors. `Caddyfile.proxy` with `docker-compose.proxy.yml` puts a Caddy in
   front of Wabi, which gets the HTTPS certificate. It needs a domain and ports 80 and 443
   forwarded on your router, and your home address is then public.
   See [Public HTTPS](deployment/FRESH_INSTALL.md#public-https).
2. **A small rented relay.** A rented machine takes the visitors and passes them home
   through WireGuard. It works behind CGNAT, needs no forwarded port and keeps your home
   address out of DNS. It costs money every month.
   See [A home server behind a small rented relay](deployment/RELAY_VPS_WIREGUARD.md).
3. **Private access**, for a closed group: Wabi's own Tailcat for supported desktop
   clients (inviting somebody new through it is not finished, see
   [PROJECT_STATUS.md](PROJECT_STATUS.md)), or a private VPN such as WireGuard, Headscale or
   Tailscale. Nothing is open to the internet.
4. **Cloudflare tunnel**, last and optional. It works behind CGNAT and costs nothing, but
   Cloudflare then stands between you and your visitors.

| Mode | Public home IP? | Who else is involved | Good for |
|---|---:|---|---|
| Localhost / LAN | No | Nobody | Same machine / house / local studio |
| Reverse proxy at home | Yes | DNS, certificate authority | Public server, own internet line |
| Rented relay + WireGuard | Not in DNS | The relay's host, DNS, certificate authority | Public server behind CGNAT |
| Private overlay VPN (WireGuard/Headscale/Tailscale) | No | Depends on the control server | Trusted team/friends |
| Wabi Tailcat private access | No open port | Tailcat + DERP path unless self-hosted | Supported desktop clients behind CGNAT |
| Cloudflare tunnel | Not in DNS | Cloudflare | Public address without a router change |

Wabi's core chat and server never require one of these companies.

### What Cloudflare was doing for free, and what replaces it

- **Soaking up floods.** Nothing in Wabi or Caddy replaces this. Wabi's own limit stops one
  address from hammering the server, not a flood that fills your internet line. With a
  relay, the flood hits the relay's provider, and what they do about it is up to them.
- **Hiding your home address.** A relay keeps it out of DNS and away from people who only
  open the site. The server's own outgoing requests, such as a link preview or the image
  proxy, still come from your home address, with Cloudflare as well as with a relay. A web
  app built with `VITE_TURN_SERVER` set to the home address shows it to everybody. A reverse
  proxy at home hides nothing.
- **HTTPS certificates.** Caddy gets and renews them by itself, for free.
- **No port forwarding, and working behind CGNAT.** The relay or private access.
- **Telling visitors apart.** Cloudflare's tunnel never gave you this: behind the plain
  tunnel Wabi sees every visitor as one address, so its limits and address bans cannot tell
  them apart. Both new set-ups can. Somebody who keeps the tunnel can add
  `docker-compose.tunnel-edge.yml`.
- **Who can read the traffic.** Cloudflare ended HTTPS, so it could read what browsers
  sent, except what the app itself encrypts. A relay you rent can read the same, and so can
  its hosting company. With a proxy at home only your own machine can. Wabi's message
  encryption is experimental, not independently verified and not proof against the people
  who run the server.

### Moving a server off the Cloudflare tunnel by hand

No Wabi script does this for you.

1. Make a backup: [BACKUP_AND_RECOVERY.md](deployment/BACKUP_AND_RECOVERY.md).
2. Remove an old `WABI_TRUSTED_PROXIES` from `.env`. The proxy set-up fills it in itself; for
   the relay, set it to the relay's one address with `/32`, as its guide says.
3. Set up the proxy or the relay under a **second name**, such as `new.wabi.example`, while
   the tunnel keeps running. This makes the server's container again, so people are
   disconnected for a moment. Docker stops the old one before it starts the new one; never
   delete the WabiDB lock file.
   The proxy set-up shuts port 3001 except on this machine. The plain tunnel's own Caddy
   still reaches Wabi. If your tunnel points somewhere else, look first at where it points.
   - If you use `docker-compose.tunnel-edge.yml`, go back to the plain tunnel first, or the
     site goes down here: remove its `COMPOSE_FILE` and `COMPOSE_PROFILES` lines and run
     `docker compose --profile tunnel --profile tunnel-named up -d`.
   - If you use `launch.sh` with `DOMAIN` in `wabi.config`, write the second name there too
     while you test. It stops when the two names differ.
4. Test the second name from another network: sign in, send a message, upload a file, call.
5. Choose a quiet hour: people get errors for some minutes. Change the DNS record of the
   real name from the tunnel to your address or the relay's. When Cloudflare keeps your DNS,
   set the record to "DNS only". With their proxy left on, their servers stand in the middle
   again, and every visitor seems to come from them. When `nslookup wabi.example` shows the
   new address, set the real name in `WABI_PROXY_DOMAIN` (and in `DOMAIN`, or on the relay) and start it
   again, so that Caddy gets the certificate.
6. Give DNS a day. Then stop the tunnel and remove its token:
   `docker compose stop cloudflared-named caddy-tunnel`, delete the
   `CLOUDFLARE_TUNNEL_TOKEN` line in `.env` and in `wabi.config`, set
   `USE_TUNNEL_PROFILE=false` where that name stands, and delete the tunnel in Cloudflare.

People stay signed in, because the name they open does not change.

## 3. HTTPS and browser media permissions

Browser microphone/camera access generally requires a secure context: HTTPS, `localhost`, or another browser-recognized secure origin.

Do not assume that plain `http://192.168.x.x` or an arbitrary private IP will receive the same media permissions as `https://community.example` or `http://localhost`.

Caddy is the repository's boring reverse-proxy/TLS option, not a mandatory component. nginx/Traefik or another correctly configured proxy can fill the same role.

When using a reverse proxy, preserve the HTTP and realtime upgrade behavior Wabi requires and keep the origin private where practical.

The proxy also has to let a request of at least 3 MB through. On a network without WebSocket the app sends a whole board in one ordinary request, and a member's may have that much. Caddy sets no limit by itself. nginx takes 1 MB, so write `client_max_body_size 4m;` into the `server` block, or more for files that go up in one piece, such as a DWG drawing to be converted.

For rate limiting and address bans to see the real client, the proxy must set `X-Forwarded-For` (`X-Real-IP` is not used for this) and `WABI_TRUSTED_PROXIES` must name the proxy: an address such as `127.0.0.1`, or a range such as `192.0.2.0/24`. (Versions before 22 December 2026 need the part after the slash, `127.0.0.1/32`, and ignore a plain address without saying so; writing it always works.) The server log names an entry it cannot read. Without the setting everybody behind the proxy or tunnel counts as one visitor. Opening the page and loading its files then has a wider limit for all of them together (since 26 December 2026; 20 times `WABI_RATE_LIMIT_RPS` and `WABI_RATE_LIMIT_BURST`), so that one of them cannot keep the others from opening Wabi; every other request still shares the ordinary one. See [Public HTTPS](deployment/FRESH_INSTALL.md#public-https). The break-glass `/api/operator` routes do not depend on it: the main port answers 403 to every `/api/operator` request whatever the proxy sends, and those routes are served only on the separate operator port on `127.0.0.1` (`WABI_OPERATOR_PORT`, default 3091). Never forward that port (`docs/SECURITY-MODEL.md` §7).

## 4. Calls and media

Wabi's calling implementation has evolved across WebRTC and Wabi relay/media-lane paths. Optional coturn and LiveKit profiles exist for deployments that need TURN/SFU behavior.

The safe operator rule is:

- reaching the **Authority's web/realtime endpoint** is required;
- TURN is only required when the selected WebRTC/NAT path needs it;
- LiveKit is only required when the deployment explicitly enables that SFU path;
- Cloudflare is not inherently required for calling;
- do not infer current media behavior from an old diagram or an old “default transport” sentence.

For transport-level implementation detail and current limitations, use [architecture/CALLING_TRANSPORT_ARCHITECTURE.md](architecture/CALLING_TRANSPORT_ARCHITECTURE.md) and [PROJECT_STATUS.md](PROJECT_STATUS.md).

Calling remains an area where real-device/network acceptance matters. A green browser harness is not proof that every NAT, Bluetooth, mobile, or screenshare case is release-certified.

## 5. Tailcat private access

Wabi's optional private-access integration provides reachability without making the Authority publicly listen for inbound internet traffic.

Important boundary:

- **transport grants reachability, not membership**;
- Wabi authentication/authorization still decides what the user can do;
- member/client keys should be revocable independently;
- disabling the feature should remove its runtime footprint;
- public DERP infrastructure has its own operator/SLA/privacy boundary; self-host DERP if that boundary matters to your community.

See [features/PRIVATE_ACCESS_GUIDE.md](features/PRIVATE_ACCESS_GUIDE.md) and [deployment/DERP_SELF_HOST_GUIDE.md](deployment/DERP_SELF_HOST_GUIDE.md).

## 6. Multi-node Wabi is a different problem

### Authority

`WABI_SERVER_ROLE=authority` is the normal state-owning runtime.

Advanced operators can set `WABI_NODE_ID` to a stable, unique ID for this Authority, using 1–64 ASCII letters, digits, hyphens or underscores and starting with a letter or digit. The default remains `node-1` for ordinary single-Authority installs. Keep the value across restarts: changing it after rooms are created can make this server refuse their writes because their recorded owner ID stays the old value. Restore the original ID instead of editing placement events. New channels and private conversations now commit a local owner placement with creation; older rooms can receive a matching local placement through the [stopped-Authority backfill](deployment/ROOM_PLACEMENT_BACKFILL.md). Selected durable chat, channel and group-membership writes now carry their observed owner and epoch into the sequencer; a changed placement is rejected before commit. Live-room sends also receive an entry-point check before entering the session cache. Other room operations still lack this sequenced admission. There is no operator move command, remote-room routing or complete atomic owner fence. Setting a node ID does not create another room owner, a voting node, a standby or automatic recovery.

### Anchor — experimental

The current `anchor` runtime is a **proxy to one Authority without local community state**. It intentionally starts without opening WabiDB. An operator can enable a bounded, temporary in-memory copy of eligible uploads; this does not make the Anchor an Authority.

Current boundary:

- `WABI_AUTHORITY_URL` is required and must be an origin. HTTPS is required for a public upstream. Loopback HTTP works for development; protected private/Tailcat IP HTTP needs `WABI_ANCHOR_ALLOW_PRIVATE_HTTP=true` and an actual private transport. The Anchor's public member-facing endpoint also needs HTTPS;
- Anchor is not another writer/Authority;
- HTTP streaming and WebSocket upgrade forwarding have focused loopback checks, including Engine.IO polling and Socket.IO WebSocket connection;
- matching public `/_app/immutable/` frontend assets come from the Anchor's embedded build without an Authority request; absent versions fall back to the Authority. A [three-process loopback check](testing/THREE_SITE_REAL_AUTHORITY_PREFLIGHT_2026-09-27.md) compared one chunk at both Anchors. This is static byte offload, not community availability;
- `WABI_ANCHOR_UPLOAD_CACHE_MB` optionally caches verified canonical uploads. Every hit rechecks availability and digest with the Authority; revocation or Authority loss prevents a hit. A [real Authority-to-Anchor loopback check](testing/REGIONAL_UPLOAD_CACHE_2026-09-27.md) passed, but physical bandwidth savings are unmeasured. See [regional upload cache operations](deployment/REGIONAL_UPLOAD_CACHE.md);
- physical multi-network and long-lived realtime acceptance remain open, so Anchor is **not yet a proven regional realtime edge**.

Do not put “regional HA” or “automatic failover” in front of this behavior.

### Trusted helper pairing

An Authority grants helper capabilities when it creates a pairing token. A helper heartbeat can report current load and reachability, but cannot grant itself another capability. The Authority keeps node IDs, one-time tokens, node secrets, revocations and granted capabilities in `node_registry.json`. On Unix, saves use a private `0600` file and an atomic replacement; a damaged or unreadable registry now stops Authority startup instead of silently replacing the trusted-node list with an empty one. Restore this file from a verified instance backup rather than deleting it to make startup succeed. This registry is for scoped helpers; it is not a voting membership list, a writer lease or proof of a recoverable standby.

With the December 2026 authorization work (in `main` since 22 December 2026), two things changed for helpers. A helper with the blob-cache capability now sends its node ID and node secret (`x-wabi-node-id`, `x-wabi-node-secret`) when a mirror job fetches a file's bytes and details from `/api/blobs/{hash}`, because those two routes now answer `401` to a caller with neither an account credential nor a paired blob-cache helper's credential. A helper built before that change fails its mirror jobs with `download failed: 401` until it is updated; its pairing stays valid, so update the Authority and its blob-cache helpers together. The helper list and LAN route tokens (`/api/lan/discover`, `/api/lan/route`) are for registered members only: a guest or a bot gets `403`. A LAN route for a media room names only a helper paired with the media relay (call) capability; if none is online the route answers `204`, so a worker-only helper is no longer offered for calls. Routes for blob downloads, uploads and cache reads still go to any online helper that reported a local address. Nobody has checked a real Authority and helper pair after this change.

Since it came into `main` on 24 December 2026, three more things have changed for helpers. A new helper does not join over plain `http://` to a public address or a public name, because its pairing code and secret would cross the internet unencrypted; use `https://`, or set `WABI_HELPER_ALLOW_PUBLIC_HTTP=true` on the helper. `scripts/wabi-media-node.py` follows the same rule. Home and private addresses, container names and local names (`.local`, `.lan`, `.home`, `.internal`, `.home.arpa`, `.localhost`, `.localdomain`, `.ts.net`) work as before, and a helper that is already paired only warns in its log. `/api/lan/discover` lists paired helpers only, no longer every machine that announces itself on the local network. A pass from `/api/lan/route` works only at the helper it names.

#### Who may add a call helper machine

In `main` since 24 December 2026 (built 22 December 2026), live since 26 December.

A call helper is a machine paired with a code that grants `media_relay`. The owner chooses who may add one, in Admin › Infrastructure. The setting is `call_helper_machines` in `admin_policies.json` (`adminsMayAdd`). While nothing is saved, the owner and admins may. When the file or the value cannot be read, only the owner may. The owner is never refused.

Under "the owner alone":

- only the owner makes a code that grants `media_relay`;
- a call helper joins only with a code the current owner made;
- admins see that such a code exists, but not its text;
- switching to it cancels every unused call helper code, the owner's too, so the owner makes a fresh one afterwards.

Under either choice, a code made by an admin stops working when that admin is banned from the server or is no longer an admin. That holds for every kind of helper.

The setting does not cover other kinds of helper, machines already paired, removing a machine (any admin may) or community entry points. The built-in helper mode always asks for `media_relay`, so under "the owner alone" only the owner's code brings one online.

A call helper is sent the id of each chat whose call it carries. The id of a direct message contains both people's account numbers, so whoever runs the machine can tell who is in that call. A group's id does not name its members. Private calls are hidden from staff inside the app. That does not hide them from a helper machine that carries them, or from whoever runs the server. The machine is not told who made its pairing code; the server keeps that for the owner and admins.

No Wabi app sends a direct or group call through a helper machine today, but a member of the chat can do it through the API. Carrying calls through a helper is experimental and off in default builds. Saving the setting sends every connected app a signal with nothing in it, so open admin pages read the setting again.

The call relay (TURN) is a different thing. It is set up on the server machine and this setting does not cover it. The username it is given contains the account number of the person who asked for it.

### No second server

One Authority holds the state of a community. Wabi does not copy it to another running server and elects nobody when it is down. For a dead computer there are backups: [deployment/BACKUP_AND_RECOVERY.md](deployment/BACKUP_AND_RECOVERY.md). A stopped server can be [moved to another machine](deployment/BACKUP_AND_RECOVERY.md#candidate-controlled-move-of-a-stopped-authority) by hand.

See [architecture/SERVER_MESH_PLAN.md](architecture/SERVER_MESH_PLAN.md).

Code for copying the database between computers and for voting which one takes over was built into every server until 30 December 2026, switched off, unfinished and never used. It was taken out. These settings do nothing any more: `WABIDB_EXPERIMENTAL_REPLICATION`, `WABIDB_PEER_ENDPOINT`, `WABIDB_SYNC_INTERVAL_MS`, `WABIDB_ALLOW_PRIVATE_HTTP`, `WABIDB_REPLICATE_SIDECARS`, `WABI_SYNC_TOKEN`, `WABI_CHECKPOINT_PEER_VERIFY_CONFIG` and `WABI_RECOVERY_PUBLISHER_CONFIG`. Gone with it: the routes `/api/sync` and `/api/standby`, the operator routes `peer-verifications` and `publications`, the start option `--recovery-node-config`, the program `wabi-db-replica-dev`, the backup tool's commands `seal-passive-move` and `activate-passive` and its option `--passive-replica`, and pairing codes for the helper roles `standby` and `backup`. The last state is kept under the Git tag `takeover-code-2026-12-30`.

## 7. Operator sequence

For a new server:

1. Start one Authority locally.
2. Verify `http://localhost:3001/livez` and `/readyz` for the Docker default.
3. Create the owner account and exercise normal chat/workspace behavior.
4. Take a baseline backup.
5. Add one ingress/private-access layer.
6. Add optional TURN/SFU/helpers only if your use case needs them.

When debugging, prove each layer independently:

```text
process alive → application ready → local/LAN access → proxy/tunnel → media helper → client UX
```

An ingress outage is not necessarily an Authority outage. A DERP/TURN/SFU failure is not necessarily a chat/storage failure. Keep observability and troubleshooting scoped to the layer that actually failed.

## 8. Related files

- [Alternative communications transports](COMMUNICATIONS_TRANSPORTS.md) — research inventory of mesh, radio, through-the-earth, acoustic, satellite, and telecom integration paths
- `docker-compose.yml` — canonical minimal Authority plus optional profiles
- `Caddyfile.proxy` + `docker-compose.proxy.yml` — Wabi behind its own Caddy; `Caddyfile.example` for a Caddy installed on the machine; `Caddyfile.tunnel` and `docker-compose.tunnel-edge.yml` for the Cloudflare tunnel
- [deployment/RELAY_VPS_WIREGUARD.md](deployment/RELAY_VPS_WIREGUARD.md) — a rented relay in front of a home server
- [deployment/FRESH_INSTALL.md](deployment/FRESH_INSTALL.md) — first install
- [deployment/BACKUP_AND_RECOVERY.md](deployment/BACKUP_AND_RECOVERY.md) — recovery
- [architecture/WABI_MULTI_SERVER_ARCHITECTURE.md](architecture/WABI_MULTI_SERVER_ARCHITECTURE.md) — independent servers in one client
- [architecture/SERVER_MESH_PLAN.md](architecture/SERVER_MESH_PLAN.md) — intra-deployment topology and HA acceptance gates
