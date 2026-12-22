# Optional STUN/TURN for Wabi

Wabi's Socket.IO media relay uses the same reachable server connection as the
application. It does **not** require coturn or LiveKit. TURN is an additional
WebRTC/P2P path when direct connectivity cannot traverse NAT.

Since 2026-11-29 a 1:1 call on the default Automatic route tries a direct
WebRTC connection first. Without TURN, two people whose networks cannot reach
each other directly wait about 8 seconds and then continue through the
application relay, so the call still connects. With a working TURN server the
direct attempt connects through TURN instead. Group calls and voice channels
use the application relay first either way. See the
[route handshake](../architecture/CALLING_TRANSPORT_ARCHITECTURE.md#direct-call-route-handshake-2026-11-29).

An HTTP tunnel can expose Wabi behind CGNAT, but does not make that host's TURN
listener and UDP relay ports publicly reachable. If you set TURN up by hand,
keep `WABI_TURN_ENABLED=false` until you have tested a reachable TURN endpoint.
Installs made by the setup scripts can have the relay switched on by the
script: `scripts/launch.sh` does it when that run starts coturn and the address
is public. `scripts/setup-forWindows.ps1` starts nothing: it does it when TURN
was not turned down and the address is public, and the relay then works only if
you start the stack with the `--profile turn` command it prints; see
[Installs made by the setup scripts](#installs-made-by-the-setup-scripts).
Those owners should still run the check described there. Do not advertise a
private address to public clients or treat the proxied app hostname as a TURN
address.

## Runtime credentials, not frontend secrets

The server reads these settings at startup:

```dotenv
WABI_TURN_ENABLED=true
WABI_TURN_URI=turn:turn.example.com:3478
TURN_HMAC_KEY=<operator-generated shared secret>
TURN_EXTERNAL_IP=<reachable public IP literal>
TURN_REALM=turn.example.com
```

Generate the shared secret with `openssl rand -base64 32`. Keep it private and
shared with coturn. `WABI_TURN_SECRET` can override `TURN_HMAC_KEY` for Wabi's
issuer; it must match the actual coturn key. An explicitly empty override is an
error, not a fallback.

The URI accepts `host[:port]`, `turn:host[:port]` or `turns:host[:port]`, with
bracketed IPv6. Default ports are 3478 and 5349 respectively. Paths, embedded
credentials and query strings are rejected. Use `turns:` only with a working TLS
listener and trusted certificate.

Authenticated clients obtain expiring credentials from
`GET /api/media/turn-credentials`. Runtime endpoint changes need no frontend
rebuild. Browser cache and pending requests belong to the selected
server/account/session/relay. Non-TLS runtime TURN also supplies self-hosted
STUN. No set-up script or Dockerfile turns Google STUN on; see
[With no STUN or TURN](#with-no-stun-or-turn).

Never put the HMAC secret in `VITE_*` values. Explicit legacy
`VITE_TURN_USERNAME`/`VITE_TURN_PASSWORD` compatibility remains, but these values
are public in compiled assets and are not the recommended deployment path.
`VITE_TURN_SERVER` and `VITE_TURN_PORT`, which `launch.sh` and
`setup-forWindows.ps1` write, are compiled into the public app files too. So
anyone who can load the app can read the relay's host and port from them,
whatever sign-in rule `GET /api/media/runtime` applies (that route names the
relay only to signed-in members and guests). A server that hands out runtime
credentials does not need them: the client prefers the runtime relay.

The relay password's lifetime is set by the server (24 hours today), not by a
`.env` line.

## Installs made by the setup scripts

`scripts/launch.sh` and `scripts/setup-forWindows.ps1` write `TURN_HMAC_KEY`,
the secret coturn and the server share. They also write
`WABI_TURN_ENABLED=true` and `WABI_TURN_URI=turn:<TURN_EXTERNAL_IP>:3478`:

- `launch.sh` when this run starts coturn and `TURN_EXTERNAL_IP` is a public IP.
- `setup-forWindows.ps1` when you keep the TURN profile (no `-DisableTurn`, and
  not answering no to the TURN prompt) and give a public IP. This script starts
  nothing; it prints a `--profile turn up -d --build` command. If you start the
  stack without `--profile turn`, coturn is not running but the server still
  hands out relay passwords, so then set `WABI_TURN_ENABLED=false` (or re-run
  the script with `-DisableTurn`).

With `127.0.0.1`, a private or CGNAT address, or something that is not an IP,
the relay stays off and the script says so.

What `launch.sh` does on later runs (an ordinary run; the last item covers
`--reconfigure` and a run with `.env` or `frontend/.env` missing):

- It does not change a `WABI_TURN_ENABLED`, `WABI_TURN_URI` or
  `WABI_TURN_SECRET` line you set yourself, with one exception: after a run
  without coturn has set `LAUNCH_CALL_RELAY_SWITCH=paused`, it cannot tell a
  `WABI_TURN_ENABLED=false` you leave in place from its own. The next run that
  starts coturn sets it back to `true` only when `WABI_TURN_URI` is an address
  the server accepts and the relay secret is set. When `WABI_TURN_URI` is
  missing or one the server refuses, that run leaves the relay off and names
  the three lines to delete (`WABI_TURN_ENABLED`, `WABI_TURN_URI` and
  `LAUNCH_CALL_RELAY_SWITCH`) so the next run writes them again.
- It marks the switch it turned on itself with `LAUNCH_CALL_RELAY_SWITCH`, and
  turns only that switch off on a run that does not start coturn
  (`--no-turn-profile`, or `CALLS=off` or `CALLS=external_turn` in
  `wabi.config`).
- Its relay step checks every relay line before it writes one. It stops only on
  a relay line the server would refuse however Compose reads it: a
  `WABI_TURN_ENABLED` that is not `true` or `false`, or
  `WABI_TURN_ENABLED=true` with a missing or empty `WABI_TURN_URI`, a
  `WABI_TURN_URI` the server cannot parse (see the URI rules above), or an
  empty secret. When it stops it has written no relay line. For a line it
  cannot be sure of (a trailing comment, text after a closing quote, `export`, a
  `$`, a backslash, a line with the same name inside another key's quoted value,
  or a character other than plain printable ASCII at either end of the value,
  inside quotes or before a comment, such as a no-break space) it warns, writes
  no relay switch or address, and lets the server decide when it starts.
  Its stop and warning messages name the line and the reason, never the value,
  because a relay address may hold a login and a password.
- Before the relay step, `launch.sh` reads `.env` with bash. A line bash cannot
  run (spaces around `=`, `KEY: value`, an unquoted space inside a value, or
  `${VAR}` naming a variable that is not set) stops it there. The script names
  the line number and does not show the line, because it may hold a secret.
  Write such lines as `KEY=value`, quoting a value that has spaces.
- When a `WABI_TURN_SECRET` you set differs from `TURN_HMAC_KEY`, the warning
  comes on a run that starts coturn. The "coturn would refuse the server's relay
  passwords" warning, with "set on, but calls cannot use it until those two
  secrets match", is given only when `WABI_TURN_URI` names this machine. When it
  names a host name, the script says coturn would refuse them if that name is
  this machine, and that another relay must use `WABI_TURN_SECRET`. When it
  names another public IP address of the same kind (IPv4 or IPv6), the script
  says that relay is not the coturn this run started and must use the server's
  secret. A private, tailnet or loopback address, an address of the other kind,
  or an IPv6 address in the same /64 gets the wording for a host name, because
  `.env` does not say whether it is this machine. With no `WABI_TURN_ENABLED`
  line and a differing secret, the relay stays off and the script says why. It
  never changes `WABI_TURN_SECRET` on an ordinary run; it adds `TURN_HMAC_KEY`
  only when that line is missing or a placeholder (a placeholder followed by a
  comment counts). On a run that starts coturn, a `TURN_HMAC_KEY` line with a
  trailing comment may reach coturn and the server as two different keys, so the
  script does not switch the relay on from it and never calls that key shared;
  it warns instead.
- The exception: `launch.sh --reconfigure`, or a run when `.env` or
  `frontend/.env` is missing or empty, writes `.env` again from scratch. Since
  22 December 2026 it first saves the old file as `.env.bak-<UTC time>` (and
  `frontend/.env` in the same way) and prints the name; earlier versions keep
  no copy. This happens before the relay step, with or without coturn.
  It drops the relay lines you wrote (`WABI_TURN_ENABLED`, `WABI_TURN_URI`,
  `WABI_TURN_SECRET` and `LAUNCH_CALL_RELAY_SWITCH`), generates a new
  `TURN_HMAC_KEY`, and generates a new `JWT_SECRET`, which signs everyone out.
  The front door lines, `WABIDB_ROOT_KEY`, `WABI_JWT_KEY` and a `WABI_PORT_OUT` that
  names an address are carried over; with such a `WABI_PORT_OUT` also the three
  `WABI_TURN_*` lines, when `WABI_TURN_SECRET` is one of them. The copy holds your keys: delete it when you no longer need it.
  Copy `.env` first yourself if you run an earlier version.

`scripts/deploy-clean.sh` does not change `.env`. It rebuilds and recreates the
`wabi-server` service, and by default it starts or updates coturn only when
`.env` switches the server's call relay on for this machine's coturn, or may do
so: the relay is on, the server signs with the secret coturn reads, and the
relay address is not a public address other than `TURN_EXTERNAL_IP`. When that
is not so, it says so at start and names the reason. It never stops a coturn
itself; when it leaves coturn out because the relay will not use it, it prints
the command that stops one left over from an earlier run
(`docker compose -f docker-compose.yml --profile turn stop coturn`). It reads
only `.env` and the relay names set in the shell it runs in, not relay lines
another compose file sets.

When it cannot be sure, it starts coturn and says why. That covers a relay line
Compose may read more than one way or fill in from the shell, a `TURN_HMAC_KEY`
in the shell that is not certainly the secret the server signs with, a
`TURN_EXTERNAL_IP` in the shell that is not the relay's address when `.env` does
not also put the relay on another machine, and a relay address other than
`TURN_EXTERNAL_IP` that is private, on a tailnet, of the other IP family or in
the same IPv6 /64.

`--turn-profile` starts coturn even when the relay will not use it, with a
warning; `--no-turn-profile` never starts it. With an empty `TURN_HMAC_KEY`, in
`.env` or in the shell, it starts no coturn either way, because coturn exits at
once without a secret. On Podman it leaves out `--remove-orphans`; this has not
been run on a real Podman.

Earlier scripts wrote `TURN_SHARED_SECRET`, which was never read by anything,
so on those installs neither coturn nor the server's relay worked. Running the
new `launch.sh` once with coturn (no `--no-turn-profile`, and `CALLS` not `off`
or `external_turn`) adds `TURN_HMAC_KEY`; after that you can delete the old
`TURN_SHARED_SECRET` line.

What `setup-forWindows.ps1` does on later runs. This has been run under
PowerShell 7 on Linux only, never on Windows or under Windows PowerShell 5.1.

- **Your lines.** It keeps every line of `.env` it does not own, exactly as
  written and in place: comments, your own keys, `WABIDB_ROOT_KEY`,
  `WABI_JWT_KEY`, line ends, and text that is not UTF-8. It adds a default key
  only when it is missing, and never resets one you changed. A `.env` saved as
  UTF-16, which Compose cannot read, is saved as UTF-8, and the script says so.
- **Your answers.** `FRONTEND_URL`, `PUBLIC_URL`, `ALLOWED_ORIGINS`,
  `TURN_EXTERNAL_IP`, `TURN_REALM`, `ENABLE_TURN_PROFILE` and `VITE_TURN_SERVER`
  follow this run's answers. They replace a value you edited by hand, such as a
  longer `ALLOWED_ORIGINS`; a note behind the value stays. The `Caddyfile`
  follows them too, and is replaced as a whole.
- **No answer.** Enter at the question about a domain or the public address, or
  `-NonInteractive` without `-Domain` or `-PublicIp`, keeps what `.env` has: the
  site address, the public address, a relay that is on, and your `Caddyfile`. The
  script says what it kept. To go back to an address without a domain, use
  `-Domain no`. Without `-PublicIp` it first looks the public address up on the
  internet. With `-NonInteractive` the address it finds counts as an answer;
  otherwise it asks whether to use it, and Enter means yes. Enter at the TURN
  question means yes too.
- **Where the server answers.** Without a domain the address is
  `http://localhost:` and the port that `docker-compose.yml` publishes:
  `WABI_PORT_OUT` in `.env`, or 3001. The `Caddyfile` sends everything to that
  port, apart from the media gateway's own host name.
- **Keys.** It keeps a usable `JWT_SECRET` and `TURN_HMAC_KEY`. It makes a new
  one, and says so, only when the key is missing, a public example value or
  placeholder, or one the server or the bundled relay refuses. A new `JWT_SECRET`
  means everyone signs in again, and none is written when `WABI_JWT_KEY` is set
  or the server has its own key in `data/wabi-server/jwt_secret`. When you set
  `WABI_TURN_URI` yourself, or switched the relay on yourself, it only warns
  about a `TURN_HMAC_KEY` that the bundled relay refuses or that looks like a
  placeholder, because a relay on another machine may use it. It stops before
  writing anything when `WABI_JWT_KEY`, or a `JWT_SECRET` on more than one line,
  is one the server refuses, or when the server has data and no sign-in key in
  `.env` or in `data/wabi-server/jwt_secret`, and says how to put a key back.
- **Copies.** Before it changes `.env`, `frontend/.env` or `Caddyfile` it saves
  the old file as `<file>.bak-<UTC time>` and prints which keys changed. The
  copies hold your secrets, so delete them when you no longer need them. When it
  cannot write one of the files (read-only, open in another program, or no room
  on the disk), it puts all of them back as they were and stops. If a file cannot
  be put back either, it names the copy to use. If it cannot delete a copy it made
  before it stopped, it names that one too.
- **The call relay.** It keeps any `WABI_TURN_ENABLED`, `WABI_TURN_URI` or
  `WABI_TURN_SECRET` line you set yourself, exactly as written, and lists the
  kept lines at the end. It records the values it wrote itself in
  `SETUP_WINDOWS_CALL_RELAY_SWITCH` and `SETUP_WINDOWS_CALL_RELAY_URI`, so a run
  with `-DisableTurn`, or with an address other devices cannot reach, turns off
  only the switch the script turned on. It keeps the relay off, or switches off
  the one it switched on, when a `WABI_TURN_SECRET` you set is empty or differs
  from `TURN_HMAC_KEY`. A relay it switched on, whose `WABI_TURN_URI` you then
  changed to another address, may have a secret of its own: it stays on, with a
  warning when the secret differs. It does not switch the relay on when
  `TURN_HMAC_KEY` is on several lines and the last one is empty, a public
  example, a placeholder or one the bundled relay refuses. It stops before
  writing anything when a `WABI_TURN_ENABLED` you set is neither `true` nor
  `false`, or is `true` beside an empty address or an empty key.

What it leaves to you:

- It never changes a key name that is on more than one line, a value that runs
  over several lines, or a line without `=` (`NAME: value`, or only the name). It
  names the key and adds no line over it. Write such a value as `NAME=value` on
  one line if the script should keep it up to date.
- It cannot be sure how Compose reads a value with a `$`, a backslash inside
  quotes or a quote that is never closed. A sign-in key like that is neither
  checked nor changed, and the script says so. When it cannot be sure of
  `WABI_TURN_ENABLED`, `WABI_TURN_URI`, `WABI_TURN_SECRET` or `TURN_HMAC_KEY`,
  for these reasons or the ones in the item above, it changes no relay line. The
  same goes for a `TURN_EXTERNAL_IP` that has no `=` or runs over several lines,
  and for any one it cannot read in a run without an answer. It also does so when
  coturn would get another address from a second `TURN_EXTERNAL_IP` line, or a
  `TURN_REALM` it refuses from a line the script leaves alone. A relay that is on
  stays on, one that is off stays off, and it names the line so that you can
  rewrite it; the server decides when it starts. `-DisableTurn` still switches
  off the relay the script switched on, as long as it can read
  `WABI_TURN_ENABLED`. With Podman, a line that Podman and Docker read
  differently counts as such a line too, for example one with a tab before a `#`
  comment.
- Put a key that has a `$` of its own in single quotes. Otherwise Compose
  replaces the `$` and what follows, usually with nothing.
- Unlike `launch.sh`, it does not check the shape of a `WABI_TURN_URI` you wrote
  by hand; a malformed one kept with the relay on stops the server. It keeps the
  relay off when `-PublicIp` is not written as a plain IP address (for example
  `8.8.8`, a single number, or an IPv6 address with a `%` zone).
- When the script switched the relay on, and you then pointed `WABI_TURN_URI` at
  a relay on another machine, the switch still counts as the script's. A later
  run with `-DisableTurn`, with no at the TURN question, or with a `-PublicIp`
  other devices cannot reach switches that relay off. To prevent it, delete the
  `SETUP_WINDOWS_CALL_RELAY_SWITCH` line: the switch then counts as yours.
- A `WABI_TURN_ENABLED=false` that the script wrote itself is switched on by a
  later run that keeps the TURN profile at a public address. Deleting the
  `SETUP_WINDOWS_CALL_RELAY_SWITCH` line prevents that too.

UDP and TCP port 3478 and UDP ports 49160-49200 must reach the machine from
outside. A Cloudflare tunnel does not carry them.

How to check:

1. `docker ps` shows `wabi-coturn` as Up.
2. `GET /api/media/runtime` shows `turn` with `configured: true`. This describes
   configuration, not measured reachability.
3. During a call between two different networks, `chrome://webrtc-internals`
   shows a selected candidate pair of type `relay`. The fuller test is in
   [Prove traffic, not merely startup](#prove-traffic-not-merely-startup).

The way back: set `WABI_TURN_ENABLED=false` in `.env` and recreate the server.
On a `launch.sh` install, also delete the `LAUNCH_CALL_RELAY_SWITCH` line, or
keep running it without coturn (`--no-turn-profile`, or `CALLS=off` in
`wabi.config`); otherwise, when
that line says `paused`, the next run that starts coturn switches the relay back
on. On Windows, a `WABI_TURN_ENABLED=false` you write by hand is kept by later
runs; re-running the script with `-DisableTurn`, or answering no to the TURN
prompt, also turns the relay off.

## With no STUN or TURN

STUN tells a device its own public address, which two devices need to reach each
other directly. With the call relay off, no `VITE_TURN_SERVER` and Google STUN off,
two people behind two home routers usually cannot connect directly:

- A 1:1 call on Automatic moves to the server after about 8 seconds, with a notice.
- A call set to direct only stops, with a notice.
- A direct DM fails, with a message.
- A direct file send ends as failed.

Group calls and voice channels go through the server and do not need STUN.

What to do about it, the best first:

1. Run the call relay. `scripts/launch.sh` starts coturn and switches the relay on
   when the address is public. It gives STUN as well.
2. Build the app with `VITE_TURN_SERVER` naming your relay: that gives STUN without
   relay passwords. The address is then public.
3. Google's STUN servers, for an app you build on your own machine:
   `VITE_ENABLE_GOOGLE_STUN=true` in `frontend/.env`, then build again. Google then
   gets the network address of everybody who calls. The Docker image ignores `.env`
   files, so there it stays off.

Since 22 December 2026 new set-ups write `VITE_ENABLE_GOOGLE_STUN=false`; before,
the scripts wrote `true`. A value already in `frontend/.env` is not changed, and
both scripts say so when it is `true`.

The server's log says once at each start when it hands out no relay passwords.

## Where the relay may send traffic

The bundled coturn (`turn-server/turnserver.conf.template`) refuses to relay
traffic to private, CGNAT, link-local, loopback, multicast and Docker-internal
addresses, and does no TCP relaying (`no-tcp-relay`, `no-multicast-peers` and
one `denied-peer-ip` line per range). Without these lines anyone who can get a
relay password, guests included where guests are on, could reach this
machine's own network and the services on it through the relay.

The relay also refuses the same private and internal IPv4 ranges written as
IPv6: IPv4-mapped (inside `::ffff:0:0/96`), IPv4-compatible (inside `::/96`) and
the NAT64 prefix `64:ff9b::/96`. These extra lines refuse no public address in
any spelling. The local NAT64 prefix `64:ff9b:1::/48` is not refused. On the
default Docker network the relay has no routable IPv6 address, as far as the
configuration shows. These lines matter if you turn IPv6 on for Docker, use host
networking or install coturn by hand. `TURN_ALLOWED_PEER_IPS` (below) accepts
only private addresses written as plain IPv4 (10.x, 172.16-31.x, 192.168.x,
100.64-127.x) or inside `fc00::/7`; an IPv6 spelling of an IPv4 address is
refused.

To allow chosen private addresses, set `TURN_ALLOWED_PEER_IPS` in `.env`: single
addresses or `start-end` ranges, private only, separated by commas, for example
`TURN_ALLOWED_PEER_IPS=<first address of your home range>-<last address>`. Any
other value stops coturn with a plain message. Recreate coturn after changing it
(`docker compose --profile turn up -d --force-recreate coturn`). Allowing the
whole 172.16-172.31 private block reopens Docker's internal network, so list
only the addresses you need. Devices on a Tailscale or Headscale network use addresses from the 100.64-100.127
block and, for IPv6, from `fd7a:115c:a1e0::/48`; the relay refuses both. Only if
your relay must carry traffic to tailnet addresses, list just those devices here.
Whatever you list can be reached through the relay by everyone who gets a relay
password, guests included where guests are on, and listing the whole
100.64-100.127 block opens every tailnet device the relay machine can reach.

For coturn installed by hand, copy the same `denied-peer-ip`, `no-tcp-relay`
and `no-multicast-peers` lines from `turn-server/turnserver.conf.template`.

Calls where both people can only connect through the relay need the relay to
pass the call to itself. coturn treats a call to its own public address as a
call to its own private address, which the lines above refuse. So when the
bundled relay is alone in its container network, its entrypoint allows that one
address and no other. Only the relay listens there, over UDP; there is no TCP
relaying. Your home network, Docker's other containers, loopback and cloud
metadata stay refused. To check it, look in the container's `docker logs` for
the line "calls where both people need this relay are allowed", and in coturn's log
for a `White listing` line naming the same address. When the entrypoint cannot
tell that the relay is alone, it allows nothing extra, says in `docker logs`
that these calls will be refused and why, and still starts coturn. That happens
when the relay has more than one address, when another program listens or
receives in its network, or when the public address is IPv6. Then a 1:1 call on
Automatic moves to the server after about 8 seconds, and a 1:1 or small group
call on a device set to direct only, and a direct file transfer, fail. Voice
channels are not affected.

For the bundled Docker relay, write TURN_EXTERNAL_IP as one address. The
`public/private` form makes coturn allow whatever private address is written
there, and a wrong one breaks every relayed call.

For coturn installed by hand or run with host networking: do NOT add
allowed-peer-ip for this machine's own LAN address. It opens every program on
the machine that receives UDP. Accept that these calls are refused, or run
coturn in its own container.

These lines and the setting were added on 11 December 2026, the IPv6 spellings
and the relay's own address on 12 December 2026. They are checked by a test
that renders the configuration, not by a running coturn; the owner's check with
a real call (step 1 below, on a test machine) is what shows these calls work.
coturn 4.6.2 skips a line it cannot read and keeps running without it, rather
than stopping. After recreating coturn, check in this order:

1. Confirm that a call between two networks still connects through the relay,
   including one between two phones on mobile data from different carriers with
   one phone set to direct only. Such a call is refused only when the
   entrypoint could not tell that the relay is alone in its network (see
   above); in that case the log's `denied in the range` line names the relay's
   own private address, not a public one, and putting the old template back
   does not help.
2. Read the logs. The template writes coturn's log to files under
   `/var/log/turnserver` and not to the console, so read both:
   `docker logs wabi-coturn` and
   `docker exec wabi-coturn sh -c 'grep -rhE "Black listing|White listing|Wrong address|denied in the range" /var/log/turnserver/'`.
3. `Wrong address format` means coturn skipped a line and is running without it.
4. `denied in the range` naming a public address means a line is wrong: put the
   previous template back and restart coturn.
5. Check that a relay allocation to an address on your own network is refused.

## Optional coturn deployment

Root Compose passes `.env` to Wabi; select coturn explicitly:

```bash
docker compose --profile turn up -d coturn
```

Normal `docker compose up -d` does not select the profile. Apply server
environment changes using the normal stopped-writer/backup/recreate procedure,
including both WabiDB locks; see the
[update runbook](TIM_IYOKU_UPDATE_RUNBOOK.md). A container restart alone does not
reload Compose environment values. Preserve live data and custom mounts.

The entrypoint requires an explicit IP and nonempty scalar secret; it does not
guess a historical public IP. The generated private configuration uses
`use-auth-secret` and the HMAC key. A domain in `TURN_EXTERNAL_IP` is not an IP
literal. When that address changes, update the deployment and recreate coturn.

The template's UDP range, **49160–49200**, matches Docker's published relay
ports. TCP/UDP 3478 and the UDP relay range must be reachable through every
firewall/NAT/container layer. Allocation can succeed while media fails if those
layers disagree. This small range is not a large-public-service capacity claim.

## TLS is a separate gate

Publishing TCP/UDP 5349 does not create a TLS listener. To opt in, supply
certificates through the existing read-only `turn-server/certs` mount and set
coturn's `cert`, `pkey` and `tls-listening-port` directives. Give the container
UID read access without making the private key world-readable. Arrange renewal
through existing certificate management; no unrelated host package installation
is needed to validate Wabi.

Only after successful TLS negotiation and allocation, select
`WABI_TURN_URI=turns:turn.example.com:5349`. Wabi generates TCP TLS TURN URLs,
not unsupported `turns:?transport=udp` or plaintext STUN on a TLS port.
Application HTTPS and TURN TLS are independent listeners.

Review coturn resource limits and peer address policy before broad public
exposure. Issued credentials are bearer credentials: Wabi account revocation
prevents new issuance but does not invalidate an already-issued coturn
credential. The existing 24-hour lifetime remains because active peers do not
yet rotate their ICE credentials in place.

Bot accounts receive no relay credentials: all three credential routes
(`POST /api/auth/turn-credentials`, `GET /api/media/turn-credentials`,
`GET /api/media-turn/turn-credentials`) answer `403` to a bot key. Registered
members and guests still receive them.

## Prove traffic, not merely startup

1. Verify Wabi readiness and authenticated credential issuance. Invalid
   authentication must be denied; disabled TURN must not issue credentials.
   Runtime media status describes configuration, not measured reachability.
   Check `GET /api/media/runtime` with a member's `Authorization: Bearer`
   header: without a sign-in (or with a bot key) it still says whether the
   relay is configured, but shows `media.turn.server` and `media.turn.port` as
   `null`.
2. From outside the server network, test STUN and authenticated allocation over
   the intended transport. Verify the returned IP and published relay range.
3. Force WebRTC to `iceTransportPolicy: 'relay'`, exchange media/data, and check
   the selected candidate pair and byte counters. A listed relay candidate alone
   is insufficient. An ordinary Wabi call may use its independent WebSocket
   relay, so it does not prove TURN.
4. Repeat with two real devices/networks where available. Test TLS separately.
   Never paste the HMAC secret into diagnostic pages or publish credentials.

The [Trickle ICE sample](https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/)
helps inspect candidate gathering, not bidirectional media.
The [upstream coturn configuration reference](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf)
documents address mapping, authentication and relay ranges.

## CGNAT decision

If the listener times out and the operator confirms CGNAT without forwarding,
use the existing application relay. Do not advertise dead TURN, repeatedly
restart Wabi, weaken authentication or switch to host networking. A separately
reachable self-hosted TURN machine is an optional operator choice, not an
implicit paid/third-party dependency.

Tim's direct page, owner login and authenticated Socket.IO initialization were
verified on 2026-09-08 over SSH/Tailscale with external HTTP requests blocked in
the browser. The public tunnel stayed online. Wabi itself can bypass Cloudflare;
public visitors still need a reachable entry point. See the
[delivery record](../plans/2026-09-08-turn-runtime-delivery.md) for evidence and
limits, including what was not tested.
