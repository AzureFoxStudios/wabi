# Slowing down password guessing without locking anyone out

Status: built. Written before the code and corrected after two reviews (22 December
2026; section 8). Audit note
`unauthenticated#8`, backlog row B-24. No task in the round 8 build order
covers it.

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

Checked and left out: the owner's recovery codes (`POST /api/auth/recover`), invites, helper pairing tokens, bot keys, Lore tokens and
the operator secret are long random values made by the server or the operator's
own tool, not things a person thinks up. Guessing them is hopeless at any speed.

## 3. The numbers (all in `login_guard.rs`)

- 5 wrong tries: no wait at all.
- Then one try after each wait: 30 seconds, 1, 2, 4, 8, and at most 15 minutes.
- One hour after the last wait ends, the count is forgotten.
- A right password clears that person's own count at once.
- IPv6: a whole /64 is one address.
- One network may hold a limited number of counts: 1,024 for an IPv4 address. An IPv6
  customer may own anything from a /64 to a /48, so each size has a limit: 64 for a /64,
  128 for a /60, 256 for a /56, 512 for a /52 and 1,024 for a /48. Each block has sixteen
  times the addresses of the one before but only twice the room, so nobody can use up more
  than half of the next bigger one, where their neighbours are.
- Further tries from a full network share 256 counts with waits of at most 30 seconds, so
  whoever floods made-up names uses up only their own network's room.
- One address, or one account, gets two password checks at a time (section 7).
- Memory: at most 65,536 counts for strangers and 16,384 for signed-in and known
  devices, about 25 MB together when an attack has filled everything.

So one address gets about 100 to 200 tries a day at one name instead of
864,000. By filling its own room with made-up names first, it can get one try every 30
seconds, 2,880 a day. An attacker with more real addresses gets that much for each: a whole
/48 up to about 200,000 a day. A tighter cap for the account, or for the /48, would be a
button that keeps the owner out, so there is none. What stops a large botnet is a
password that is not on a list. There is also no limit across names: one address
can still try one common password on many names at the general limit of 10 a second.

An account can be typed by its name or its handle. Those are two counts (so
twice the tries) when they differ, because joining them would tell a stranger that they belong together.

## 4. Known devices

Behind a proxy or tunnel without `WABI_TRUSTED_PROXIES` every visitor has the
same address, so a stranger who floods a name shares a count with its owner.
Nothing in the request tells them apart except something the owner's device
already holds. So every sign-in and every session refresh also hands the device a
**device proof**: the account id, the sign-in id and a time, signed with the
server's key. It opens nothing. It only says "count this device on its own".

- The web and desktop app keep the proofs of the newest five accounts for each
  server and send them (`x-wabi-device-proof`) when signing in. They survive signing
  out. The terminal client keeps one.
- A proof counts only for the account it was made for, and apart from the step-up
  count of the session it came from. If that device's own
  count is used up, the ordinary address count is tried too, so a stolen proof
  cannot keep the device out.
- Changing the password, a staff reset, or signing out that account everywhere
  makes older proofs void. The device that changed the password gets a new one.
- The proof keeps the sign-in id over refreshes, so refreshing never gives a
  thief fresh tries.
- A used recovery code also returns a proof for that account.

The general request limit (10 a second for each address and route) has the same
weakness: behind a shared address one flood on a route uses up everyone's share. So a
request with a genuine proof has its own share on the sign-in route, one for each
account at each address. (It was one for each proof at first. A proof is handed out at every
sign-in, so a member could collect as many shares as they liked.) A signed-in
session has its own on step-up and password change, and the address share still
serves when a copy has used that up. The recovery route has no general limit and no
count: the code is 122 random bits and checking one costs next to nothing.

## 5. What the real owner notices while somebody floods their name

| Owner's situation | What happens |
|---|---|
| Already signed in | nothing from guessing at the name |
| Signing in on a device used before | nothing |
| New device, server sees real addresses | nothing; the owner's address has its own 5 tries |
| New device, and hundreds of addresses send passwords at once | may be told "the server is checking a lot of passwords right now" and has to press again. A device used before is not affected |
| New device, everyone shares one address, flood running | may be told to wait each time, because the stranger takes the turns. See below |
| The same, after the flood stops | at most 15 minutes |
| Somebody guesses at step-up with a stolen session of the owner | that sign-in has to wait; signing in again starts a new count |

The fifth row is the honest limit of this design. The request is the same in every
respect as the stranger's, so whatever lets one through lets the other through.
What gets the owner in, surest first:

1. Set `WABI_TRUSTED_PROXIES` on the server and restart. That ends the problem
   for everybody. The server log says so when sign-ins arrive through a proxy nobody
   configured.
2. Any device used before.
3. The server's own address on the home network, past the proxy: a different address
   for the count.
4. A recovery code: "I run this server and lost my password" on the sign-in page. It sets
   a new password, signs everybody out, and the app keeps the proof it returns. (Since 23
   December; before, it was a request made by hand that left the password as it was. The
   password is hashed only after the code was found right, in the line of signed-in people.)

More limits behind a shared address:
- A stranger who sends more than 10 requests a second to the sign-in route, naming
  nobody, stops sign-in for every member without a proof. Right after the upgrade
  nobody has one; each device gets one at its next refresh, within 15 minutes of use.
- The same on the refresh route stops sessions from being renewed while it lasts.
- Somebody there who also has a copy of the owner's device proof can use up that device's
  own tries and requests as well. Changing the password makes the copy void. A used recovery
  code does not.
Setting `WABI_TRUSTED_PROXIES` ends all of them. The first two are older than this work.

## 6. Not telling strangers which names exist

- The count is on what was typed, whether or not it exists.
- Unknown names, guests, bots and switched-off accounts all get the answer a
  wrong password gets. (Guests used to get their own sentence.)
- All of them cost one password hash of the normal strength, and the name lookup
  reads the whole list in every case.
- The count is checked before the lookup and the hash (with a device proof, after the
  lookup and before the hash).
- Left over: behind a shared address a right password clears the count, so a patient
  stranger can notice that somebody signed in to a name. Signing up and joining as a
  guest still say when a name is taken (audit note `unauthenticated#4`).

## 7. How the store behaves

- A try is counted before the hash and taken back if the password was right, so
  many tries sent at once do not get past the limit. More than five right sign-ins to one
  account from one address at the same moment are asked to try again in a second. A request whose
  sender hangs up is finished and counted all the same.
- One check keeps a processor busy for about a quarter of a second. So strangers get all
  processors but one, and signed-in and known devices have half of them to themselves
  besides. One address or account gets two at a time and its others wait behind those. Who
  waits longer than 8 seconds is told so (429, `type: "PasswordChecksBusy"`), and that is not
  a wrong try. Signing up and choosing a new password wait in the same lines.
- Names are never stored, only a keyed fingerprint with a key made at start.
- Nothing running is ever thrown out to make room. Filling the table takes at least
  64 networks, and every count in it costs a password check. Then new tries are counted in 4,096 overflow counts, chosen by address
  and name, with waits of at most 30 seconds. Signed-in and known devices have their
  own table, which only genuine sign-ins can fill.
- The Greek letter sigma has two small forms; both count as one name.
- A typed name over 1,024 bytes is treated as unknown without comparing it.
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

## 8. What the independent review changed

A second AI agent tried to break the first version, with tests. It proved, and these
are fixed: filling the table kept the owner out even at an address of their own; a copied,
void proof used up the owner's sign-in requests; a stranger in the same IPv6 /48 could
hold up the owner (that count is gone); a copied proof held up step-up; a second account
in one browser pushed out the first one's proof; a name of megabytes cost seconds; some
spellings of `@name` had counts of their own. Its attacks are now tests in
`tests/password_guessing_contract.rs`. What it proved and is not fixed is written
above as a limit.

A third agent did the same with the second version, and these are fixed as well: one host
could use up the room of its whole IPv6 /48 and so hold up an owner who lived in it; twenty
proofs of one member were worth twenty-one times the general limit; a flood of passwords took
every processor, also from known devices; wrong recovery codes filled the table without costing
the sender anything (they are no longer counted); the web app sent a wrong current password
twice when changing it; the desktop app's host page sent no proof; and a plain address in
`WABI_TRUSTED_PROXIES`, as the log advised, was ignored without a word.

No person has reviewed this, and nobody has tried it behind a real proxy.
