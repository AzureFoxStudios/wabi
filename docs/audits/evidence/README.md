# Evidence for the 2026-11-03 backend security audit

The top-level artifacts in this directory were produced in the sandbox on 2026-11-03 and
are committed so a reviewer can re-check claims without trusting prose. The
`2026-12-authz/` folder holds the December 2026 authorization audit (below).

| File | What it proves |
| --- | --- |
| `ci-enforcement-2026-11-04.txt` | re-landing of the workflow half (SHA pins, Node2Shell floors, fingerprint steps, supply-chain job): pin check 94/94, gate advisory+blocking exit 0, gate unittests 57/57 with migration applied |
| `npm-audit-before.json` | `npm audit --json` against `HEAD`'s `frontend/package.json` + lock (14 vulns: 2 critical, 5 high, 7 low) |
| `npm-audit-after.json` | same command against the patched lock (10 vulns: 1 critical, 2 high, 7 low) |
| `bun-test-before.txt`, `bun-test-after.txt` | full `bun test --isolate src/lib` on Bun 1.4.4, baseline vs patched: 2892 pass / 3 skip / 6 fail / 58008 expects / 2901 tests, identical test-name sets |
| `svelte-check-before.txt`, `svelte-check-after.txt` | `npm run check`: 42 errors / 108 warnings in both, byte-identical output |
| `vite-build-after.txt` | `npm run build:only` (`vite build`) succeeds on the patched tree |
| `npm-ci-before.txt`, `npm-ci-after.txt` | `npm ci --ignore-scripts` in the verification harness |
| `ioc-spotcheck-2026-11-03.txt` | 5 clean locked packages re-checked against 80 exact IOCs / 5 names / 19 scopes and live registry metadata |
| `rustsec-2026-11-03.{md,json}` | offline RustSec matcher over 7 Cargo.lock files (948 packages, 436 2026 advisories) → 43 matches |
| `supply-chain-{advisory,blocking}.txt` | `scripts/security/supply_chain_check.py` in both modes |
| `pin-actions-check.txt` | all GitHub Actions pinned to 40-char SHAs |
| `supply-chain-unittests.txt` | `python3 -m unittest discover -s scripts/tests -p 'test_*.py' -v` → 57 tests OK |

## `2026-12-authz/`: the December 2026 authorization audit

Evidence for [the December authorization audit](../2026-12-authorization-adjudication.md)
(backlog item B-13 and items B-20 to B-26). The work was done on branch
`claude/bold-pasteur-gfch5s`; up to `f07d419` it is in `main` and live since 22 December
2026, and newer work is on the branch only. AI agents produced it and
independent AI second readers checked it; no human security reviewer has checked it.
Tests ran in a sandbox. Several files are over 1 MB: read them with a script, not whole.

Since January 2027 most of `results/` is in the branch [`docs-archive`](https://github.com/AzureFoxStudios/wabi/tree/docs-archive/docs/audits/evidence/2026-12-authz/results); [what stayed and why](2026-12-authz/results/README.md).

| File | What it holds |
| --- | --- |
| `guard-model-primer.md` | the map of the server's guards every reader started from; written before the fixes, so the code wins where they differ |
| `units.json` | the 60 units and the entry points in each |
| `leads/`, `pilot/` | notes of the 11 lead-check groups, and the pilot unit |
| `collect.py` | rebuilds the `results/` files from the workflow journals (the journals are not committed) |
| `results/rows.json` | one row per entry point (528) with guard, verdict, file and line, and each unit's side observations |
| `results/rows-open.json`, `results/uncertain.json` | the 25 insufficient and 9 uncertain rows, and how each was settled (later commits supersede some of it; the code at the branch head wins) |
| `results/examined.json` | what each of the 14 whole-server sweeps and 6 extra hunts examined (20 entries) |
| `results/leads.json` | the 27 early leads and their verdicts |
| `results/findings.json` | all 259 findings with kind and status (56 confirmed, 18 unverified). The 18 had a second reading on 10 December; this file was not updated, and the results are in the audit report's section on that round |
| `results/notes.json` | how the 186 smaller notes were sorted |
| `results/fix-results.json` | what every fix, repair, build task, repeat-run check and full test run reported, with commit, test and how the test failed before the fix. Since `f198aae` its private-range example addresses are scrubbed, and the three kept example addresses are allowlisted, so `scripts/security/private_details_check.py` passes |
| `results/review.json` | the 145 problems the independent reviews reported, their second-reader verdicts, and the 74 repair tasks |
| `results/rank-map.json`, `results/round5-plan.json` | the 136 staff-power entries checked against the owner's rank rule, and the plan that applied it |
| `results/peer-power-design.json`, `results/peer-switch-plan.json` | the design and build plan of the "Admins can act on other admins" switch |
| `results/round6-tests.json` | the missing-refusal-tests tasks, their repeat-run check and the last full test run (1410 passed, 13 failed; 12 sandbox-only, 1 timed out once) |
| `results/owner-questions.json` | the 45 open owner questions, each with a recommended answer (a) (key `check:questions`) |
| `results/owner-answers-plan.json` | the checked build plan for answer (a) of each question and its build order; when it was written nothing in it was approved or built (what is built now is in `results/round8-build-order.json`) |

One statement in `rows.json` and `findings.json` was wrong and is left as it was
reported: that no socket joins the room `lore:file-changed` is sent to. Sockets
enter it through the access-checked `join-channel`; see the `lore:file-changed`
entry in `broadcast-check.json`.

## Reproducing the frontend verification harness

The real tree cannot complete `npm ci` in a registry-restricted environment
because `frontend/package-lock.json` resolves `xlsx@0.20.3` from
`https://cdn.sheetjs.com/...` (see finding F-09 / backlog B-10). To run the
suite anyway, the harness:

1. copies `frontend/` to a temp dir (excluding `node_modules`, `.svelte-kit`,
   `build`);
2. removes **only** the `xlsx` entry from the temp `package.json` and
   `package-lock.json`;
3. runs `npm ci --ignore-scripts --no-audit --no-fund`;
4. writes a minimal `node_modules/xlsx` stub (`index.js`, `index.d.ts`,
   `package.json`) so type-only imports and the test file resolve;
5. copies repo-root `shared/` to the temp dir's parent so the
   `../../../../shared/...` imports in frontend source compile.

Steps 1–5 were applied identically to the **HEAD** dependency set and the
**patched** dependency set. The 6 failing tests are all in
`src/lib/workspaces/sheets/fileAdapter.test.ts` and need the real `xlsx` XLSX/ODS
round-trip implementation; they fail identically before and after. No failure is
attributable to the four version bumps.

## Reproduction commands

```bash
python3 scripts/security/pin_actions.py --check
python3 scripts/security/supply_chain_check.py --mode advisory
python3 scripts/security/supply_chain_check.py --mode blocking
python3 scripts/security/npm_audit_gate.py --mode blocking
python3 -m unittest discover -s scripts/tests -p 'test_*.py' -v
python3 scripts/security/generate_authz_matrix.py
python3 scripts/security/generate_cve_register.py
git clone --depth 1 https://github.com/RustSec/advisory-db.git /tmp/advisory-db
python3 scripts/security/rustsec_report.py /tmp/advisory-db \
  --out docs/audits/evidence/rustsec-2026-11-03
```

## What is deliberately absent

No `cargo audit` / `cargo deny` / `cargo tree --duplicates` / `cargo check` /
`cargo test` / desktop `cargo build` log exists: there is no Rust toolchain in
this sandbox. No GitHub Actions run log exists either. The audit report
(`../2026-11-backend-security-audit.md`, §4 and §6) lists these as open items.
