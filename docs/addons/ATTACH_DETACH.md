# Attaching and detaching add-ons (KISS reference)

Wabi add-ons are **compile-time attached** and, where a runtime switch exists,
**runtime-toggled**. There is no package installer: the server binary is
self-contained, and `GET /api/addons` is the single source of truth for what a
given server can actually do right now.

Settings → Add-ons lists them under "Included with this server": one row each,
with a switch for owners and admins where the server has one. An add-on that is
off and has no switch (Webhooks) is not listed.

## In-app switches (Settings → Add-ons)

Compiled-in add-ons can be turned on/off from the app by an owner/admin — no
compose edit, no rebuild:

| Add-on | Applies | Notes |
|---|---|---|
| Steam | immediately | Routes 404 while off |
| Game search and covers | immediately | On from the start. The server asks Steam's store for typed names and for covers; no account or key |
| Tailcat | immediately | Uses its own manager (kill-switch semantics) |
| Lore | next restart | The Lore service attaches at startup (health check + rehydrate) |

While `addons.json` cannot be read, every add-on is off unless its environment variable
switches it on. Switching one keeps a copy of the damaged file and starts a new one.

The switch is persisted in `<data_dir>/addons.json`
(`{"switches": {"steam": true}}`) and resolved as
**env var → persisted switch → compiled default**, so an operator who sets
`WABI_STEAM_ENABLED=1` in compose keeps control.

API: `POST /api/addons/{id}/switch` with `{"enabled": true|false}` (owner/admin
session required). `GET /api/addons` reports `runtimeSwitch` per add-on so the
UI knows which rows are flippable, and `enabled` always reflects live state.

### Setting up Steam

1. On the server, set `WABI_STEAM_PUBLIC_URL` to the address people open, for
   example `https://chat.example.org`: HTTPS, no path. Steam sends people back to
   it. Without it nobody can link an account.
2. Optional: set `STEAM_API_KEY` (<https://steamcommunity.com/dev/apikey>). Only
   picking from your own library, "You play these the most" and achievements need
   it. Linking an account and searching games by name work without it.
3. Restart the server, then switch Steam on in Settings → Add-ons.
4. Each member links their own account in Settings → Games → Open Steam.

## Build-time attach / detach

```bash
# Lean core: no optional add-ons at all
cargo build --release -p wabi-server

# Curated bundle (webhooks + lore)
cargo build --release -p wabi-server --features addons

# One add-on at a time
cargo build --release -p wabi-server --features lore
cargo build --release -p wabi-server --features webhooks
cargo build --release -p wabi-server --features payments-rails

# Everything this tree can attach
cargo build --release -p wabi-server --features full
```

| Add-on | Cargo feature | Runtime switch | Notes |
|---|---|---|---|
| Lore | `lore` (alias of `wabi-lore`, in `addons`) | `WABI_LORE_ENABLED=1` (+ `WABI_LORE_MODE`, `WABI_LORE_SERVER_URL`, `WABI_LORE_BINARY_PATH`) | External Epic Games Lore CLI/service; the service is only registered after a successful health check, so `enabled` in the inventory means "reachable right now" |
| Webhooks | `webhooks` (alias of `wabi-webhooks`, in `addons`) | — | Latent: the service is unwired, so it reports `enabled: false` even when compiled |
| Payment rails | `payments` (alias of `payments-rails`) | — | Crypto / EU SEPA / US rails; frontend catalog is gated on the capability |
| Tailcat | always compiled | in-app: `POST /api/tailcat/enable` (owner, explicit confirm) | Disabled by default = no subprocess, no listener, zero footprint |
| Steam | always compiled | `WABI_STEAM_ENABLED=1` (+ `STEAM_API_KEY`, `WABI_STEAM_PUBLIC_URL`) | Routes 404 while disabled |
| Game search and covers | always compiled | on by default; `WABI_GAME_SEARCH_ENABLED=0` turns it off | Typed names stay possible while off |
| Server map | frontend bundle only | — | Client-side workspace, loaded from the static allowlist |
| Translator Assist | frontend bundle only | in-app toggle (client-side) | Local-first; no server proxy |

Detach = rebuild without the feature (build-time) and/or leave the runtime
switch off. Nothing in core requires an add-on to be present.

## Frontend (bundled) add-ons

Bundled frontend modules live behind a **static allowlist**
(`frontend/src/lib/addonInventory.ts`, `BUNDLED_FRONTEND_IDS`, plus the
`components/plugins/*.svelte` glob) and are never remote-imported. Detaching one
means removing it from the allowlist and rebuilding the frontend — there is no
runtime unload. Client-only entries (youtube-sync, spotify-sync,
translator-assist) are always reported as available; backend-backed entries
(steam) follow the server inventory.

## Orphaned add-on material (not attached to any build)

| Path | State | Action needed |
|---|---|---|
| `core/addons/persistence-disk` | 408-line JSONL disk-persistence crate, no `plugin.json`, not a workspace member, not linked into `wabi-server` | Either wire it as an optional feature (per-channel disk persistence) or delete it — today it compiles nowhere |
| `core/addons/server-map` | Frontend workspace only; no backend crate | Fine as a bundled client add-on; the map workspace UI is imported directly by core panels |

The retired `wabi-mesh` coordinator was removed from the tree (crate, routes, state,
and inventory entry): multi-node work now goes through helper nodes
(`/api/nodes`), WabiDB replication, or `WABI_SERVER_ROLE=anchor`.

## Rules for new add-ons

1. Core must not statically import, auto-start, render, or advertise add-on code.
2. Prefer a cargo feature + a runtime env switch; report both in `GET /api/addons`.
3. Report **runtime truth** in `enabled` (can this process serve it right now?),
   and use `compiled` / `cargo_feature` / `runtime_env` to describe how it is
   attached.
4. `cargo check -p wabi-server` with no features must stay green: the lean core
   is the default.
