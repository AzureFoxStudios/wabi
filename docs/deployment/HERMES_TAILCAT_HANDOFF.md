# Hermes handoff — Tailcat private access (landed 2026-09-01)

**For:** Hermes (deployment side) — what changed, what to check before/after a deploy.
**Design + evidence:** `docs/plans/2026-09-01-tailcat-private-access.md` (read that first).
**Skill for future agents:** `.agents/skills/wabi-tailcat-access/`.

## What landed

- New workspace crate `core/addons/tailcat/backend` (`wabi-tailcat`) — unconditionally compiled,
  **runtime-gated** (like mesh). Disabled = no subprocess, no listener, zero footprint.
- `wabi-server`: `AppState.tailcat` manager; routes under `/api/addons/tailcat/*`
  (status / audit / enable{confirm:true} / disable / keys / connect); init in `main.rs`.
- Guest rate limiting is now pipe-aware (per-pipe-connection keys) — `auth.rs` `handle_guest`.
- Frontend: admin panel (Admin → Infrastructure → "Private access"), member card in Settings → Privacy & security
  (registered members only: since owner's answer 13, built in `f9c7749`, `ae78dad`
  and `92ddd7b`, in `main` since 22 December 2026, the server refuses key registration and `/connect` to guests
  and bots with 403, and leaves keys held by guests, bots or deleted accounts off the listener;
  the card itself does not say so yet; since `e989145` keys of server-banned and switched-off
  accounts, never the owner's, are left off too, at the next listener start; since `06910fd`
  registering a key another account holds answers 409 instead of 400, so a deploy check or script
  that expected 400 there needs updating), API client `frontend/src/lib/api/tailcat.ts`.
- Tauri: `src-tauri/src/tailcat.rs` commands (`tailcat_register_key`, `tailcat_connect`,
  `tailcat_disconnect`, `tailcat_status`) — expects `tailcat` on PATH (sidecar packaging is the
  follow-up).
- State on disk: `<data_dir>/tailcat/{settings.json, keys.json, audit.jsonl, addr.txt}` — include
  in backups; nothing touches postcard-encoded WabiDB records.

## Deploy record

- **2026-09-02**: feature deployed to Tim (binary sha `3f21da7f2a54e3d9`, STATIC_BUILD frontend,
  `--features addons`). Swap per runbook (both WabiDB locks cleared). Verified: container healthy,
  `:8088` health ok, public `https://wabi.chat/health` ok, SPA `<!doctype html>`, socket.io polling
  sid via public path, fresh logs clean, public addon catalog `mesh, tailcat, lore, webhooks`.
  Feature disabled by default on Tim — zero footprint.
- **Heads-up (user plan, 2026-09-02)**: the Cloudflare tunnel on Tim is planned to be CLOSED later
  this week. After that, public-URL runbook steps are void until a replacement front door exists —
  reachability will be tailnet/pipe-first. Re-audit before any next deploy.

## Deploy checklist

1. `tailcat` binary **v0.4.0 or newer** present on the host (PATH or `WABI_TAILCAT_BINARY=...`).
   Pin consciously: upstream is v0.x with no API stability promises.
2. Default pipe port = server port + 1 (configurable via `settings.json` → `pipe_port`).
   Make sure it's free on loopback.
3. Feature is OFF unless an admin enables it — no behavior change for existing instances.
4. Post-deploy probe (admin token): `GET /api/addons/tailcat/status` → `{"enabled":false,...}`.

## Follow-ups (2026-09-02 — all landed except the physical spot-check)

- ✅ Tauri sidecar bundling: `scripts/fetch-tailcat-sidecar.sh` installs the pinned release into
  `src-tauri/binaries/tailcat-<triple>` (gitignored). **`cargo check`/`tauri build` in src-tauri
  now requires the sidecar present — run the fetch script once per build machine.**
- ✅ Webview traffic routing: `tailcat_connect` starts the SOCKS tunnel + a local HTTP/WS
  forwarder and returns `{socksPort, proxyPort}`; the app switches its server URL to
  `http://127.0.0.1:<proxyPort>` and back on disconnect. The forwarder answers only requests
  addressed to its exact host and port (`127.0.0.1:<proxyPort>` or `localhost:<proxyPort>`) and
  refuses, with 403 and before dialling the server, any request carrying another web page's
  `Origin` (`null` included).
  Since 23 December 2026, in `main` since 24 December, it also wants a key that is new for every
  connection and that only the Wabi app has. Anything else gets 403. A switch on the person's own
  computer (Settings → Privacy & security → Private access, "Let other programs on this computer
  use private access") lets other programs in without the key; it is off by default, works at once,
  and web pages stay out either way. **Someone who used `curl`, a browser, `wabi-sync` or a script
  through this address has to turn it on after the update.** Limit in both positions: the Tailcat
  program's own SOCKS port stays open to programs on the same computer; this app cannot lock it.
  The server did not change. Design: `docs/plans/2026-12-23-desktop-tunnel-gate.md`.
- ✅ Discoverability: dismissible callout on the admin overview (shows only when the tailcat
  binary is present and the feature is off).
- ✅ Self-hosted DERP: `WABI_TAILCAT_DERPMAP_URL` env → listener `--derpmap-url`; guide at
  `DERP_SELF_HOST_GUIDE.md`.
- ⬜ Cross-NAT punch spot-check from a real second network — recipe in the plan doc; needs a
  physical phone-hotspot client.
