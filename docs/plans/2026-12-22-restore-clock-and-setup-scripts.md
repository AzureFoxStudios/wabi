# After a restore everyone signs in again, and the set-up scripts leave the relay working

Status: being built on `claude/restore-and-setup-scripts`, started from
`claude/bold-pasteur-gfch5s` at 1784d5a. Not in `main`, not live. Written before the code.
Owner's answers: 42, F3 and P3 in `2026-12-12-authorization-build-decisions.md` and
`2026-12-08-authorization-adjudication.md`. Tasks: the `r1-`, the last five `f3c-windows-`
and the three `p3-` records in
`docs/audits/evidence/2026-12-authz/results/round8-build-order.json`.

## What a person will notice

1. After an older backup is restored, everyone signs in again, also when the clock of the
   machine that restored it, or of the server, is wrong.
2. Signing in works at once after that, for the owner too. So does `wabi-sync login`.
3. When the clocks disagree by more than five minutes, the server still starts and its log
   says which time it saw and what to do.
4. The Windows set-up script says so when the call relay's address in `.env` is one the
   server would refuse, instead of leaving a server that does not start.
5. The set-up scripts no longer put the relay's address into the app files.

## Part 1: the sign-out after a restore

**Today.** A restore leaves a file `data/signed-out-on-restore`. The first start raises the
"signed in before this moment does not count" time to the server's clock. If that clock is
behind, sign-ins made later than the clock's reading survive.

**After.** That moment is the latest of: the server's clock, the time the restore wrote in
the file, the newest change among the last 1000 in the restored data, and every earlier
sign-out. When both clocks are behind it is still too early; then a new key in `.env` is the
way out, and the texts say so.

**A clock that ran ahead** (found by the reviewer). A sign-out time ahead of the clock is
handed to later sign-ins as their time. If the same backup is then restored again, nothing in
it names that first sign-out, and those sign-ins looked newer than the second one. So a token
whose time was raised (its expiry tells when it was really made) is accepted only if this
database knows a sign-out that late. This asks no clock and changes nothing for other tokens.
Refresh tokens are judged exactly. An access token is refused when it claims to be made after
it expires; one raised by less than its own 15 minutes is left to run out.
A restore also goes a day past a sign-out in the data that lies ahead of the clock, and past
the newest Lore connect token.

- The file has its old line plus `not-before-unix-seconds: <number>`. Without that line (an
  empty file, or one from an earlier build) the other times count. A number outside
  2020 to 2100 is ignored: a wild clock must not make new sign-ins impossible.
- Nothing refuses or delays a start because of a clock.
- The moment can lie ahead of the clock. Sign-in tokens already get at least that time.
  Lore connect tokens get it too now, or they would never work. The "password confirmed in
  the last two minutes" check counts from when the confirmation was really made.
- No stored record changes: it is the existing global sign-out entry.
- `restore`, `rotate-signing-key` and the desktop restore all write the time. The file is
  readable (mode 0644): it holds no secret, and the tool often runs as another user than the
  server.
- A folder or link in the file's place is replaced only in the restore's own private staging
  copy, never in a live data folder.

**Lock order.** The mint of a connect token already holds the revocations reader. It asks
that reader for the time and never takes a second one: a queued sign-out would block it for
good. (The task record says "read it"; taken literally that would hang.)

## Part 2: the Windows set-up script

What is already built and only gets a test: reading `.env` as Compose does, keeping every
other line, keeping the keys, naming the wrong half of a `public/private` address, never
showing a refused address.

- **The address is checked by the server's rule** (`TurnEndpoint::parse`), with the shared
  list `scripts/tests/fixtures/turn_uris.json`. It is checked only when the relay will be on
  and the line can be read for certain. A relay the operator switched on with an address the
  server refuses stops the run before anything is written: that server would not start.
  Where the script owns the switch, the relay stays off and the reason is shown.
- **Whose switch it is** goes by the exact text of the line. `FALSE`, quotes or a note make
  it the operator's.
- **An outside relay's secret** is never called wrong enough to delete.
- **IPv6**: `::/8` is not usable; zero-padded and capital forms are.
- **The start command** has `--profile turn` when the relay was chosen and the address is
  usable. It also stays when the relay is on and stays on: when nobody gave an address this
  time, or when the address in `.env` is the one given or a name. Leaving it out there would keep
  coturn from starting on an install that works today. The record did not see this case.
- Question N3 (the relay is switched on although this script starts no coturn) stays open.

## Part 3: the relay's address stays out of the app files

- `launch.sh` and the Windows script write no `VITE_TURN_SERVER`, `VITE_TURN_PORT` or
  `VITE_USE_TURNS`. The app gets the address from the server after sign-in.
- `launch.sh` only warns about an existing line. The Windows script removes the lines, keeps
  a dated copy and names them.
- Exception: when `frontend/.env` also has a `VITE_TURN_USERNAME` or `VITE_TURN_PASSWORD`, or
  a name in `VITE_TURN_SERVER` (no script ever wrote those), somebody set up a relay in the app on purpose. The Windows
  script then leaves the lines and says what that means.
- The owner was unsure about P3. Taking the address out is the cautious choice; the owner
  can correct it.

## Tests

Failing first, per record, plus: a restore an hour behind and one a day ahead; a restore
started twice; a sign-in in the same second as the start; a marker written by the released
version; the Windows script twice on one `.env`, on one edited in between, and on one with
Windows line ends. Not possible here: Windows itself, Windows PowerShell 5.1, Docker, a real
coturn, a real desktop restore, a machine whose clock is really wrong.
