# Slowing down password guessing without locking anyone out

Status: design, written before the code (22 December 2026). Audit note
`unauthenticated#8`, backlog row B-24. No task in the round 8 build order
covers it. Section 8 says what changed while building.

## 1. The problem

A wrong password was answered 401 and forgotten. Anyone could try about ten
passwords a second against any account, for ever, and a stolen signed-in
session could guess at the "type your password again" step the same way.

The usual cure, "lock the account after N wrong tries", is forbidden here: who
knows a name could then keep its owner out. So the count belongs to **whoever
is guessing**, never to the account.

## 2. Where a typed secret is checked

| Place | Who is counted |
|---|---|
| `POST /api/auth/login` | the network address together with the typed name, or the known device (section 4) |
| `POST /api/auth/stepup` | the sign-in the request came with |
| `POST /api/auth/change-password` (current password) | the same sign-in, same count as step-up |
| `POST /api/auth/recover` (owner's recovery code) | the network address, for wrong codes only; a right code is always accepted |

Checked and left out: invites, helper pairing tokens, bot keys, Lore tokens and
the operator secret are long random values made by the server or the operator's
own tool, not things a person thinks up. Guessing them is hopeless at any speed.

## 3. The numbers (all in `login_guard.rs`)

- 5 wrong tries: no wait at all.
- Then one try after each wait: 30 seconds, 1, 2, 4, 8, and at most 15 minutes.
- One hour after the last wait ends, the count is forgotten.
- A right password clears that person's own count at once.
- IPv6: a whole /64 is one address. Because one customer or tunnel provider
  account often gets a whole /48 (65,536 of those), a /48 is counted as well:
  25 wrong tries for one name, then waits of at most 1 minute.
- Memory: at most 65,536 counts for strangers and 16,384 for signed-in and known
  devices, about 80 bytes each.

So one address gets about 100 to 200 tries a day at one name instead of
864,000. An attacker with many real addresses gets that much for each of them.
A cap for the account as a whole would be a button that keeps the owner out, so
there is none. What stops a large botnet is a password that is not on a list.

An account can be typed by its name or its handle. Those are two counts when
they differ, because joining them would tell a stranger that they belong together.

## 4. Known devices

Behind a proxy or tunnel without `WABI_TRUSTED_PROXIES` every visitor has the
same address, so a stranger who floods a name shares a count with its owner.
Nothing in the request tells them apart except something the owner's device
already holds. So every sign-in and every session refresh also hands the device a
**device proof**: the account id, the sign-in id and a time, signed with the
server's key. It opens nothing. It only says "count this device on its own".

- The app keeps one proof per server and sends it (`x-wabi-device-proof`) when
  signing in. It survives signing out.
- A proof counts only for the account it was made for. If that device's own
  count is used up, the ordinary address count is tried too, so a stolen proof
  cannot keep the device out.
- Changing the password, a staff reset, or signing out that account everywhere
  makes older proofs void. The device that changed the password gets a new one.
- The proof keeps the sign-in id over refreshes, so refreshing never gives a
  thief fresh tries.
- A used recovery code also returns a proof for that account.

The general request limit (10 a second for each address and route) has the same
weakness: behind a shared address one flood on the sign-in route used up everyone's
share. A request with a genuine proof gets its account's own share on the sign-in
route, and the recovery route has no general limit, because the code is 122 random
bits and checking one costs next to nothing.

## 5. What the real owner notices while somebody floods their name

| Owner's situation | What happens |
|---|---|
| Already signed in | nothing; sessions are not affected |
| Signing in on a device used before | nothing |
| New device, server sees real addresses | nothing; the owner's address has its own 5 tries |
| New device, everyone shares one address, flood running | may be told to wait each time, because the stranger takes the turns. Ways in: a device used before, a recovery code (always works, and makes the device known), the server console, or setting `WABI_TRUSTED_PROXIES`, which ends the problem |
| The same, after the flood stops | at most 15 minutes |
| Somebody guesses at step-up with a stolen session of the owner | that sign-in has to wait; signing in again starts a new count |

The fourth row is the honest limit of this design. The request to the server is
identical in every respect to the stranger's, so whatever lets one through lets the
other through.

## 6. Not telling strangers which names exist

- The count is on what was typed, whether or not it exists.
- Unknown names, guests, bots and switched-off accounts all get the answer a
  wrong password gets. (Guests used to get their own sentence.)
- All of them cost one password hash of the normal strength, and the name lookup
  reads the whole list in every case.
- The count is checked before the lookup and the hash.

## 7. How the store behaves

- A try is counted before the hash and taken back if the password was right, so
  many tries sent at once do not get past the limit. A request that is
  cut off stays counted.
- Names are never stored, only a keyed fingerprint with a key made at start.
- Nothing running is ever thrown out to make room. When the table is full, new
  strangers share 1,024 overflow counts chosen by name, with waits of at most 30
  seconds, so only a name under attack is affected. Signed-in and known
  devices have their own table, which only genuine sign-ins can fill.
- A restart forgets everything.
- The lock is a plain mutex held for a table lookup, never across a hash and
  never together with the revocation or owner locks.
- The log gets at most one line every 10 minutes, without a name, when a name
  collects 50 wrong passwords in an hour.
- `POST /api/admin/users/clear-login-lockout` clears every count for that
  account, under the same rank rule as a staff password reset. Nobody can clear
  their own: a thief with a stolen admin session would otherwise reset the
  step-up count for ever. For the same reason one admin can clear one account five
  times, then has to wait like after wrong passwords.
- A staff password reset clears the member's counts too.
