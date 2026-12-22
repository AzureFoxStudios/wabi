# Places stub + addons nest — code vs <host> live (R7b)

## Symptom

```bash
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' http://<host>:3001/api/places
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' -H "Authorization: Bearer $T" http://<host>:3001/api/addons
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' http://<host>:3001/api/channels
# Broken: places/addons → 200 text/html (SPA index)
# Healthy: places/addons → 401 application/json without a token (JSON, not SPA HTML); with a token 200 application/json
# Healthy control: channels → 200 application/json
```

## Root cause

SPA `serve_static` fallback returns index.html 200 for paths not nested under `/api`. Client that expects JSON gets HTML → JSON.parse spam. **If channels is JSON but places/addons are HTML, binary is old / missing nests — not a FE bug.**

## Code shipped (2026-08-01)

`core/crates/wabi-server/src/api/places.rs`:
- `GET /` → `{"places":[]}`
- nested at `/api/places` via `routes.rs` + `mod.rs`

`/api/addons` already has real handler in source (`addons.rs` + `.nest("/addons", ...)`). Live HTML = <host> binary predates nest → **redeploy**.

Also prefer JSON-404 catch-all for unknown `/api/*` before SPA fallback (see `api-spa-fallback-and-stubs.md`).

## Client layer (R7a — already)

`parseApiJson` + content-type + `markEndpointUnsupported` — silences console while ops lag. Do not thrash more FE after guards.

## Board language

- **Code done** = module + nest + `cargo check -p wabi-server`
- **Live green** = <host> curl content-type application/json
- Never mark R7b fully green on source alone while curl is HTML

## After deploy prove

```bash
curl -s -H "Authorization: Bearer $T" http://HOST:3001/api/places   # {"places":[]}
curl -sI -H "Authorization: Bearer $T" http://HOST:3001/api/addons | rg -i content-type
```
