# Run the checks

One command, from the top folder of the repository:

```bash
node scripts/check.mjs          # the quick ones, a few minutes
node scripts/check.mjs all      # everything below, about an hour the first time
node scripts/check.mjs unit     # only this one; several names are fine
node scripts/check.mjs --list   # their names
```

It ends with "7 of 7 passed" or names what failed, shows the last lines and says where the whole output is. It installs nothing, deletes nothing and never touches `data/`.

| Name | What it looks at | Needs |
|---|---|---|
| `records` | Documents, set-up scripts and records say what the code does | Python 3 |
| `changes` | Every change to the app has a [change note](../../changes/README.md), and a picture when people can see it, compared with `origin/main` | Node 22, git |
| `scripts` | The helper programs in `scripts/` | Node 22 |
| `private` | No private addresses, no data of a running server, no unpinned programs | Python 3 |
| `languages` | Every text is there in English, Spanish and Thai | Node |
| `unit` | The web app, piece by piece | Bun 1.4.4, `npm ci` in `frontend/` |
| `types` | The parts of the web app fit together | the same |
| `server` | The server, the database, the terminal client | Rust (picked by `rust-toolchain.toml`), about 10 GB of free disk |
| `lore` | The server with Lore | Rust |
| `power-loss` | The database when the power goes | Rust |
| `browser` | The size of the first visit, then the real app in a real browser, against empty servers of its own | all of the above, Playwright's Chromium, on Linux `xvfb` |

The first seven are the quick ones.

**What a failure means.** Something is wrong until you know otherwise. A few tests cannot pass on some machines (no IPv6, signed in as root); `.agents/skills/wabi-run-tests/SKILL.md` lists them with the reason. The command does not hide them, so that a new failure is never mistaken for an old one.

**On a bad signal.** `node scripts/one-bar/check.mjs --program target/release/wabi-server` opens the real app over a line as slow as one bar of phone signal and says when it got worse. Run it when you change how the page starts, the offline copy, the live connection or how a message is sent: [One bar of signal](ONE_BAR.md).

**What it does not run.** The container install (`docker build`), the checks of the installed desktop app (`scripts/desktop-*-smoke.mjs`, see [Build the desktop client](../deployment/BUILD-NATIVE.md)), calls between real devices, and the Windows script tests where PowerShell 7 is missing. GitHub runs the last on every pull request, and the first on each one that changes more than the page.

**A run on GitHub that says "cancelled".** A newer push to the same pull request stopped it, so look at the newest run: it holds the answer. Runs on `main`, for a tag, on the schedule or started by hand are never stopped this way.

**A check that is not there.** It is not waiting, it was never started. A pull request that touches nothing but the page (`frontend/src`, `static`, `scripts`, `test`), `changes/` or `docs/` skips the server's tests, the container install and the installers, because they would find nothing. The exact list is at the top of `.github/workflows/server-checks.yml`. After the merge, `main` runs everything. For the server's tests and the installers before that, start `build.yml` by hand on the branch: `gh workflow run build.yml --ref BRANCH`.

GitHub does not use this command: its jobs name each step so that they can run side by side. `scripts/tests/test_check_command.py` fails when a step of `ci.yml`, `server-checks.yml` or `frontend-checks.yml` is missing here.
