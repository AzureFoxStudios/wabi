# Wabi Multi-Node Runtime Plan

> **Status:** In progress; this document distinguishes available behavior from working-tree candidates and future gates.
> **Last revision:** 2026-12-30: copying the database between computers and electing a new Authority were taken out of Wabi. The code and its records are kept under the git tag `takeover-code-2026-12-30`.
> **Owner:** Backend / state-plane / runtime workstream.

## 1. Goal

Give Wabi a bounded multi-node path without turning a small self-hosted community into an active-active distributed database by default.

The preferred progression is:

1. one **Authority** owns canonical community state;
2. **Helper nodes** offload bounded work/media/cache jobs;
3. optional **regional Anchors** proxy canonical traffic to the Authority and serve matching embedded versioned app assets locally;
4. when the Authority's computer dies, somebody restores the newest encrypted backup on another one. By hand, on purpose: two computers that both think they are the server would tear the community apart.

Nearby TURN/SFU/media infrastructure is independent from backend-state failover.

## 2. Terminology

- **Authority** — the canonical Wabi server and WabiDB writer.
- **Helper** — paired worker with scoped capabilities (CPU, thumbnails, transcode, search, media relay, etc.). Helpers do not become authorities by implication.
- **Anchor** — stateless regional HTTP/WebSocket entry point to one Authority. It owns no WabiDB state and can serve public versioned app assets from its embedded build.
- **Legacy mesh coordinator / `wabi-mesh` addon** — deprecated prototypes. They are not proof of state replication or failover.

## 3. Current Baseline

### 3.1 Authority + helpers

The normal `wabi-server` process is the Authority. `--helper-mode` runs the outbound helper-node client and uses the core node registry/job/media infrastructure.

Helper identity, pairing, revocation, heartbeat/reachability and bounded capabilities live in `core/crates/wabi-server/src/nodes/` and related core modules. This is the multi-machine path for ordinary Wabi installations.

### 3.2 Regional Anchor runtime

`WABI_SERVER_ROLE=anchor` now enters the stateless Anchor router **before** JWT resolution, WabiDB open, upload-directory creation or normal Authority startup. `WABI_AUTHORITY_URL` is required.

Current boundary:

- HTTP method/path/query/body/auth forwarding with streamed request and response bodies: implemented and tested in the current working tree;
- matching `/_app/immutable/` assets from the Anchor's embedded build are served locally for GET/HEAD; missing versions and all other paths still reach the Authority. A [real three-process loopback check](../testing/THREE_SITE_REAL_AUTHORITY_PREFLIGHT_2026-09-27.md) compared a 28,424-byte chunk at both Anchors. This is static byte offload, not local chat state or a physical uplink result;
- Anchor rebuilds forwarding identity headers. By default it reports only its immediate socket peer. With explicit `WABI_TRUSTED_PROXIES`, it uses the shared rightmost-untrusted client resolver and forwards that resolved address followed by its real socket peer. The Authority must trust the Anchor and every intended upstream proxy in that chain to recover the member address; trusting an arbitrary client range permits spoofing. HTTP and WebSocket use the same resolver. Public health/errors omit private Authority URLs; detailed connection failures stay in operator logs;
- Anchor accepts HTTPS Authority origins, loopback HTTP for development, or literal private/Tailcat IP HTTP only with `WABI_ANCHOR_ALLOW_PRIVATE_HTTP=true`; it rejects URL credentials, paths, query strings, and upstream redirects. The opt-in does not secure the private link or the member-facing Anchor listener;
- local WabiDB state on Anchor: none by design;
- Authority unavailable: canonical proxied requests and cached uploads fail with `503 authority unavailable`; local `/health` and embedded public app assets may still respond but cannot serve community state;
- WebSocket upgrade proxying: implemented in the current working tree; focused loopback tests cover authenticated WebSocket frames and actual Engine.IO polling plus Socket.IO WebSocket connection. A [real Authority plus two-Anchor disposable run](../testing/THREE_SITE_REAL_AUTHORITY_PREFLIGHT_2026-09-27.md) also passed two-site sign-in, cross-Anchor live messaging and upload/cache checks, one-Anchor loss and expected Authority-loss 503. Physical multi-network, long-lived session and operational acceptance remain open. Anchor still forwards chat/API to the Authority rather than owning regional conversation state.

### 3.3 Moving the Authority to another computer

By hand, with the server stopped: the [offline tool](../deployment/BACKUP_AND_RECOVERY.md#candidate-encrypted-stopped-instance-tool) encrypts and restores the complete data and uploads. A [controlled move](../deployment/BACKUP_AND_RECOVERY.md#candidate-controlled-move-of-a-stopped-authority) marks the old machine so that it refuses to start, starts the new one, and can later [fill the old machine again as a passive copy](../deployment/BACKUP_AND_RECOVERY.md#rejoin-the-retired-machine-as-a-passive-copy). The mark (`writer-fenced-v1`) stops a machine you control. It cannot stop one you cannot reach.

A running server can also write [encrypted backups](../deployment/OPERATOR_CHECKPOINT_CONTROL.md) by itself. Those hold the core data and always restore as an inactive copy. There is no automatic take-over and no election.

### 3.4 Media and relay selection

The frontend can measure configured relay `/health` latency and independently prefer responsive file, TURN and SFU relays. TURN credentials use the selected relay id. Media placement can therefore be regional even while Authority state remains centralized.

This improves the media path; it is not backend-state failover.

## 4. Deprecated / Legacy Paths

### 4.1 `core/addons/mesh` / `wabi-mesh`

The old addon is compatibility-only scaffolding. It must not be extended into the production node architecture. `wabi-server` no longer links it as a runtime dependency.

### 4.2 `WABI_MESH_ENABLED` coordinator

`core/crates/wabi-server/src/mesh.rs` is retired. Setting the old `WABI_MESH_ENABLED` path now fails closed with migration guidance rather than starting a heartbeat loop against a nonexistent receiver or reporting fake synchronized state.

Use:

- core helper nodes for worker/media health;
- `WABI_SERVER_ROLE=anchor` for a stateless regional gateway.

## 5. What Wabi Does Not Claim Today

- no copying of the database between running servers;
- no automatic failover and no election;
- no active-active multi-writer community state;
- no shared Socket.IO namespace/presence across independent backends;
- no geo-aware selection of chat/API Authority;
- no guarantee that an Anchor keeps chat writable while its Authority is down.

## 6. Recommended Deployment Modes

### Small / LAN community

```text
Clients -> Authority
              |
              +-> optional helper computers
```

Multiple machines on one router should normally be helpers, not multiple pretend Authorities.

### Regional media acceleration

```text
Bangkok user -> nearby TURN/SFU/media relay --+
Florida user -> nearby TURN/SFU/media relay --+-> Authority
SF user      -> nearby TURN/SFU/media relay --+
```

Chat/API still terminate at the Authority unless a regional Anchor is explicitly deployed.

### Several regions

```text
Clients -> regional Anchors -> Authority -> helper/media/cache nodes
```

If the Authority dies, the community is down until it is back or a backup is restored.

## 7. What must be true before anybody calls this highly available

1. WebSocket and Socket.IO through an Anchor measured across real sites.
2. A complete encrypted backup restores on a clean computer, and nothing that was deleted comes back.
3. A tested runbook for the move, after which the old computer cannot take writes.

## 8. Cross-References

- `docs/architecture/GEOGRAPHIC_COMMUNITY_WEB.md` — canonical design for local room ownership, regional delivery, volunteer capacity and node-loss recovery
- `docs/plans/2026-09-26-geographic-community-nodes.md` — capacity arithmetic, implementation gates and three-site field acceptance
- `core/crates/wabi-server/src/anchor.rs` — stateless regional HTTP proxy
- `core/crates/wabi-server/src/nodes/` — core helper-node identity/health/capabilities
- `frontend/src/lib/relaySelector.ts` — measured relay preference
- `frontend/src/lib/turnConfig.ts` — selected TURN relay credential path
- `docs/research/futuresight-multi-anchor-helper-nodes.md` — broader helper/anchor direction
