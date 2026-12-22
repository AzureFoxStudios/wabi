# Private access after a ban, and who may add a call helper machine

22 December 2026. Work branch `claude/private-access-bans`; not merged, not deployed.
Task records: `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`
(ids `q13c-*`, `q13b-*`, `p1-*`, `p2-*`, `q12b-*`).

## What a person notices

- A banned member's computers lose the private connection as soon as the ban is saved. They come
  back by themselves when the ban is lifted, unless somebody blocked or forgot the device.
- Admin › Private access says why a device does not get in, instead of "Allowed".
- The desktop card tells a guest that private access is for members, and tells a member whose
  computer is registered to another account whom to ask.
- The owner decides in Admin › Infrastructure whether admins may add a machine that carries calls.

## A. Private access

**The list.** The listener has one list of accepted devices. It is worked out from `keys.json`, the
accounts and the ban list each time the listener starts. `recheck_key_owners` works it out again and
restarts the listener only if it changed. Today nothing calls it after a ban.

| Moment | What happens |
|---|---|
| Server ban saved, or its lift saved (report or ban button) | one re-check, started before the sign-out step, so it also runs when that step fails |
| Channel ban, timeout, or their lifts | nothing |
| Server ownership moves (transfer, recovery code, operator reset) | one re-check: the owner is exempt from the ban rule, so the exemption has to move too |

The re-check runs on its own task, because it reads accounts and the ban handler still holds locks.
It reads the state at that moment, so a quick ban and lift end in the right place whichever re-check
runs last.

**When something cannot be read.**

| Cannot be read | The owner's devices | Everybody else |
|---|---|---|
| the owner's account row | stay on | not affected |
| another account's row | not affected | that account is left off, and checked again (30 s, doubling, 5 min at most) |
| `keys.json` | the devices last seen in the file stay on | left off, and checked again |

`keys.json` that cannot be read used to count as empty: the next change would have written a new file
over it and lost every block. A change is now refused instead. If the server starts with an unreadable
`keys.json` it knows nobody's devices, the owner's included; the usual address still works.

**Routes.** `POST /keys` and `GET /connect` answer 500 instead of "members only" when the caller's
account cannot be read.

**Not changed.** The tunnel is only a way in. Sign-in and every permission check stay as they are.
A ban that runs out (only possible by editing the ban list by hand) is seen at the next re-check or
restart of the listener; that is open question N4 and is not decided here.

## B. Call helper machines

A call helper is a machine paired with a code that grants `media_relay`. It is sent the id of each
chat whose call it carries.

**Setting.** `call_helper_machines` in `admin_policies.json`: `{adminsMayAdd, changedBy, changedAt}`.
No file or no key: the owner and admins (as today). Unreadable or malformed: the owner alone.
Only the owner changes it; no password is asked. The owner is never checked against it.

**Under "the owner alone".** Only the owner makes such a code. A call helper joins only with a code
the current owner made. Admins see that a code exists, not its text. Codes without `media_relay` are
not affected.

**Switching cancels.** Every unused call helper code gets its end time set to now. Making a code,
joining with one, and the switch take one lock in the node registry: the first two share it, the
switch has it alone. So a code is either used before the switch or cancelled by it, and no admin's
code can slip in between the check and the save.

**Who made it.** Codes get an optional `createdBy`, machines an optional `pairedBy`, in
`node_registry.json` (a plain JSON file, not a WabiDB record). Older files load without them; an older
version ignores them. The helper machine itself is not told.

## Choices made without asking

1. Ownership moves also start a re-check (not in the records).
2. The owner's devices are remembered while `keys.json` cannot be read; other people's are not used.
3. A change to `keys.json` is refused while it cannot be read.
4. If the cancelled codes cannot be saved, the switch answers 503 and stays where it was.
5. Making a code, joining and switching share one lock (the records had a gap of a moment there).

6. The Private access panel moved to Admin › Infrastructure. The admin page that used to hold it no
   longer opens it, so nobody could turn private access on or see a device key in the app.

## Commits

`0071936` private access, `641a114` call helper setting, `c24e053` screens.

## Tests first

Records' tests, plus: ban and lift in quick succession; ban while the listener restarts; several
devices; a banned admin; the owner's row and `keys.json` unreadable; guest, bot and deleted account in
the key list; an admin's code used after the switch; two uses of one code at once; a code being made
or used while the owner switches.
