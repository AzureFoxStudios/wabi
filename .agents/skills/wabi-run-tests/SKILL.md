---
name: wabi-run-tests
description: Use when running or interpreting Wabi's Rust or frontend tests, especially in a sandbox with a small disk, no IPv6, a root user or a restrictive proxy.
---

# Running Wabi tests

What CI runs, how to run the same locally without filling the disk, and which
failures come from the environment rather than the code.

`node scripts/check.mjs` runs the quick checks and `node scripts/check.mjs all`
every one that needs no container or device (`docs/testing/RUN_THE_CHECKS.md`).
The rest of this page is for a single test, a small disk and reading a failure.

Before you write a test, read `docs/testing/GOOD_TESTS.md`: which tests have caught
mistakes here, and which kinds are not kept.

## What CI runs

`.github/workflows/ci.yml` (on push to `main` and every PR):

| Job | Runs |
|---|---|
| `scripts` | `python3 scripts/check-runtime-files.py`; `python3 -m unittest discover -s scripts/tests -p 'test_*.py'` (needs `pwsh`) |
| `supply-chain` | `scripts/security/*` pin, lifecycle-script and audit gates |
| `frontend-checks` (in `frontend-checks.yml`) | `npm ci`, `bun test --isolate src/lib`, a `TZ=America/New_York` calendar test, static build, the size of the first visit (`scripts/check-first-visit.mjs`), `scripts/pwa-production-smoke.mjs` under `xvfb-run` |
| `change-note` | only on a PR: a change note, or a commit that says why there is nothing to tell |

`.github/workflows/server-checks.yml` (on push to `main`, and on every PR that touches more than the page):

| Job | Runs |
|---|---|
| `test` | `npm ci` in `frontend/`; `STATIC_BUILD=1 npm run build` (+ `test -f build/index.html`); `cargo nextest run --locked --workspace --no-fail-fast` and `cargo test --locked --workspace --doc`, which together are the tests of `cargo test --locked --workspace`; then backup/restore, retention, restart and speed checks (`scripts/authority-backup-restore-smoke.mjs`, `scripts/authority-retention-smoke.mjs`, `scripts/authority-message-restart-smoke.mjs`, `scripts/message-speed.mjs --check`) against the `target/debug/wabi-server` those tests built |
| `features-full` | frontend static build, `cargo check --locked -p wabi-server --features full`, `cargo test --locked -p wabi-server --features wabi-lore --lib -- lore`, and each `core/crates/wabi-server/tests/lore_*.rs` plus `wabi_sync_contract.rs` with `--features wabi-lore --test <name>` (they are `#![cfg(feature = "wabi-lore")]`, so the workspace run compiles them to nothing) |
| `power-loss` | `cargo test --locked -p wabidb --features test-harness --lib`: the engine's tests again, with the ones in which a process stops while it saves. The power cuts of `tests::power_cut` need no feature and run everywhere |
| `container-install` | Docker image build + `scripts/authority-compose-smoke.mjs` |

`.github/workflows/build.yml` builds the installers and adds `build-server` (static
frontend build, release build, a `GET /` smoke on port 3199, retention and
desktop-host smokes; for a release tag or a run by hand also `cargo test --locked
--workspace`, which `server-checks.yml` runs for everything else). `core-browser-smokes.yml`
runs the core browser smokes by name and every other browser check through
`frontend/scripts/run-browser-checks.mjs`. Other workflows in
`.github/workflows/` cover specific areas (voice, reader, Lore UI, Tauri, …).

CodeQL runs on `main` and weekly, not on PRs: what it finds appears after the merge,
in the Security tab, and turns nothing red.

**A check that is absent on a PR is not pending.** A PR that touches nothing but the
page (`frontend/src`, `static`, `scripts`, `test`), `changes/` or `docs/` never starts
`server-checks.yml` and `build.yml`; `paths` at the top of both is the exact list, with
the few files there that the server or the installers do read. Android is built on a PR
only when `src-tauri/`, a package file or its own workflow changes.

Toolchain: `rust-toolchain.toml` pins Rust 1.93; CI uses Node 22.23.4 and Bun
1.4.4. Use the pinned toolchain, not a newer local one (AGENTS.md).

## Rust locally on a small disk

```bash
mkdir -p frontend/build   # wabi-server embeds frontend/build (rust_embed); an empty dir lets it compile
CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo test --locked -p wabi-server --no-fail-fast
CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo test --locked --workspace --no-fail-fast
```

- `--no-fail-fast` so one failing target does not hide the others.
- A `wabi-server` test build is about 8 GB in `target/`. Delete `target/`
  between big builds (for example before a `--features full` or `--release`
  build) if the disk is near its limit.
- Never commit `frontend/build` (it is git-ignored). With an empty one, the
  tests that need the real SPA fail; see the list below. For those, build it:
  `cd frontend && STATIC_BUILD=1 npm run build`.
- Run a single target the way the error line tells you, e.g.
  `cargo test -p wabi-server --test channel_access_contract`.
- CI runs these tests with [nextest](https://nexte.st), each in a process of its
  own. `cargo test` runs the tests of one file as threads of one process. A test
  that passes in only one of the two depends on its neighbours: repair it.

## Known environment-only failures (`cargo test -p wabi-server`)

Measured on `main` (2026-11-13) as root, without IPv6, with an empty
`frontend/build`. Unit tests appear twice (in `--lib` and `--bin wabi-server`).

| Needs | Test |
|---|---|
| real frontend build | `anchor::tests::anchor_serves_embedded_immutable_assets_locally_and_forwards_missing_versions` |
| real frontend build | `app_router::embedded_immutable_tests::only_exact_public_immutable_paths_are_local` |
| real frontend build | `rate_limit::tests::cold_boot_assets_do_not_exhaust_the_unmatched_allowance_but_missing_versions_do` |
| real frontend build | `boot_brand_injection`: `brand_json_cannot_break_out_of_script`, `injects_brand_into_index_and_deep_links`, `publication_with_unchanged_mtime_cannot_pin_stale_branding`, `recomposes_when_policy_changes`, `rejects_non_hex_accent`, `stock_server_serves_untouched_shell` |
| IPv6 (`::1`, os error 97) | `listener::tests::explicit_ipv6_loopback_is_preserved` |
| non-root user | `channel_access_contract::failed_retention_write_preserves_policy_and_rolls_back_new_channel` |

Fixed, not environmental (2026-12-11, branch `claude/bold-pasteur-gfch5s`):
`wabi_sync_contract::health_probe_answers` (and in stress runs any test in that
target) failed now and then with "Text file busy (os error 26)" while starting
the stand-in `lore` program the test had just written. Cause, reproduced: while
the test process held the new file open for writing, another test thread forked
a child; the child kept a copy of that handle until its own exec, and Linux
refuses to run a file something holds open for writing (6 of 30 runs at
`--test-threads=32`; 0 without sibling forks). Tests that write a program and
run it now install it with `tests/fixtures/fake_program.rs`
(`install_program`), which copies it into place from a child process, so the
test process never holds it open for writing. Write any new stand-in program
the same way; `a_fake_program_runs_at_once_while_other_threads_start_processes`
in `wabi_sync_contract` guards it, and `no_test_writes_a_program_with_fs_write`
there fails if any test file writes a shebang script with `fs::write`. A "Text file busy" seen again is real.

**A failure not on this list is real** until you show otherwise. Read its
panic message; do not assume it is the environment.

## Frontend

```bash
cd frontend
npm ci --no-audit --no-fund   # what CI uses (package-lock.json); or `bun install`
bun test --isolate src/lib    # what CI runs (also `bun run test`)
bun run check                 # svelte-kit sync && svelte-check
```

- `xlsx` comes from a tarball URL (`https://cdn.sheetjs.com/xlsx-0.20.3/...`
  in `package.json`). Some proxies refuse it (`bun install` stops with
  `ProxyConnectFailed (403) downloading tarball xlsx@…`). Then:
  `bun run check` reports exactly 4 errors, all `Cannot find module 'xlsx'`
  in `src/lib/workspaces/sheets/fileAdapter.ts` and `fileAdapter.test.ts`;
  `bun test` fails only `src/lib/workspaces/sheets/fileAdapter.test.ts`.
  Anything else is real.
- Browser smokes live in `frontend/scripts/*-smoke.mjs` (and `*-checks.mjs`).
  Most launch Playwright Chromium with `headless: false` and
  `executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH`; CI sets it to
  Playwright's Chromium and runs under `xvfb-run -a`. A few scripts read other
  variables (`WABI_CHROMIUM_PATH`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`,
  `READER_CHROMIUM_PATH`): check the script header.
  `node scripts/run-browser-checks.mjs [name …]` (from `frontend/`)
  sets them all, gives each script its own display, runs a few at a time and
  prints a failing script's output; `--list` shows what it runs and what it leaves out and why, and
  `--part 2/4` runs one of the four parts that CI shares out over machines. It needs
  `target/debug/wabi-server` (or `WABI_SMOKE_SERVER_BINARY`) with the static
  frontend embedded, both built with the same `WABI_SOURCE_REVISION`.

## Rules

- Never skip, `#[ignore]`, weaken or delete a test to get green. Fix the code
  or report the failure with its output.
- A claim that UI works needs a real browser run (AGENTS.md rule 7); unit tests,
  `svelte-check` and HTTP probes are not visual proof.
- Report which tests you did not run (for example `power-loss` or
  `features-full`) instead of implying CI coverage.
