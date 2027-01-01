# Working on Wabi on your own computer

You need Git, Rust through [rustup](https://rustup.rs) (the repository picks its own version), a C compiler, Node.js 22 with npm, and [Bun](https://bun.sh) 1.4.4 or newer. On Debian or Ubuntu the rest comes with `sudo apt install build-essential pkg-config libssl-dev curl unzip`. There is no database to start: WabiDB runs inside the server.

Never point a server you are trying things with at the data of a real community. Give it a folder of its own, as below.

## The app with a real server

Once, and again when the packages change:

```bash
cd frontend
npm ci --no-audit --no-fund
sh scripts/fetch-openmoji.sh   # emoji pictures; not in Git
STATIC_BUILD=1 npm run build   # the server takes this in when it is compiled
cd ..
```

Then in two terminals:

```bash
# 1: the server
cargo run -p wabi-server --bin wabi-server -- --data-dir ~/wabi-dev-data --host 127.0.0.1 --port 3001
```

```bash
# 2: the app; changes show up at once
cd frontend && VITE_SOCKET_URL=http://127.0.0.1:3001 bun run dev -- --host 127.0.0.1
```

Open `http://127.0.0.1:5173`. The first account you make owns the server. Without `VITE_SOCKET_URL` the app looks for a server on port 3000. An address that isn't this computer also needs `VITE_ALLOW_REMOTE_DEV=true`.

The data folder is outside the repository on purpose: it holds the keys of your test server, and Git would offer to add them. The shortcuts `bun run dev:local`, `dev:backend:local` and `start` in the root `package.json` don't work at the moment (1 January 2027). Use the commands above.

## Only the look

```bash
bun run dev:mock
```

This has no server. Accounts, uploads and permissions in there are made up, so it proves nothing beyond how something looks.

## Checks

```bash
curl http://127.0.0.1:3001/readyz     # the server is ready
cd frontend && bun run check          # types
cd frontend && bun test --isolate src/lib
cargo test --workspace                # needs frontend/build from above
```

More: [run the checks](testing/RUN_THE_CHECKS.md). A change people can notice needs a change note: [changes/README.md](../changes/README.md).

## Ports

| Port | What |
| --- | --- |
| 5173 | the app while you work on it (Vite) |
| 3001 | the server |
| 3000 | the server inside its container, or started by hand as in [Install](deployment/INSTALL.md) |
