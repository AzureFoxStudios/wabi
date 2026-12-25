# A home server behind a small rented relay

**Status:** new, in `main` since 24 December 2026 (built 22 December 2026). The Caddy, WireGuard and Wabi
settings below were tried together on one Linux machine with separate network spaces.
Nobody has followed this guide on a real rented machine yet, and no call was made.

Your Wabi stays at home. A small rented computer on the internet (a "VPS", here called
the **relay**) takes the visitors and passes them on through a private, encrypted link
(WireGuard).

```text
visitors ── HTTPS ──► relay (Caddy) ── WireGuard ──► home machine (Wabi)
```

Choose this when:

- you cannot or do not want to forward ports on your router;
- your internet provider shares one public address among customers (CGNAT);
- you do not want your home address in public DNS.

It costs money: the rented machine every month, and a domain name every year. Everything
people load, upload and watch passes through the relay, so look at how much traffic its
price includes. When you can forward ports and do not mind a public home address, the
[reverse proxy at home](FRESH_INSTALL.md#public-https) is simpler and needs no relay.

## Before you start

- At home: Linux with Wabi running in Docker and answering on `http://localhost:3001`.
- A rented machine with a public IPv4 address. The commands are for Debian or Ubuntu.
- A domain name. Point its `A` record at the **relay's** address. Do not make a record
  that names your home address.

Replace these examples with your own values:

| Example | What it is |
|---|---|
| `wabi.example` | your domain |
| `203.0.113.10` | the relay's public address |
| `10.213.49.1` | the relay inside WireGuard (you can keep it) |
| `10.213.49.2` | the home machine inside WireGuard (you can keep it) |

Below, **on the relay** and **at home** say where to type a command.

## 1. The private link

On **both** machines, install WireGuard and make a key pair:

```bash
sudo apt update && sudo apt install -y wireguard
wg genkey | sudo tee /etc/wireguard/private.key | wg pubkey | sudo tee /etc/wireguard/public.key
sudo chmod 600 /etc/wireguard/private.key
```

The last line it prints is that machine's **public** key. The private key never leaves the
machine it was made on.

**On the relay**, run `sudo nano /etc/wireguard/wg0.conf` and write:

```ini
[Interface]
Address = 10.213.49.1/24
ListenPort = 51820
PrivateKey = <what `sudo cat /etc/wireguard/private.key` prints on the relay>

[Peer]
PublicKey = <the public key of the HOME machine>
AllowedIPs = 10.213.49.2/32
```

**At home**, the same file:

```ini
[Interface]
Address = 10.213.49.2/24
PrivateKey = <what `sudo cat /etc/wireguard/private.key` prints at home>
# The relay may open connections to Wabi's port, and to nothing else at home.
PostUp = iptables -t mangle -I PREROUTING -i %i -m conntrack --ctstate NEW -j DROP
PostUp = iptables -t mangle -I PREROUTING -i %i -d 10.213.49.2 -p tcp --dport 3001 -j ACCEPT
PostDown = iptables -t mangle -D PREROUTING -i %i -d 10.213.49.2 -p tcp --dport 3001 -j ACCEPT
PostDown = iptables -t mangle -D PREROUTING -i %i -m conntrack --ctstate NEW -j DROP

[Peer]
PublicKey = <the public key of the RELAY>
Endpoint = 203.0.113.10:51820
AllowedIPs = 10.213.49.1/32
# Home starts the link and keeps it open, so your router needs no open port.
PersistentKeepalive = 25
```

On **both** machines:

```bash
sudo chmod 600 /etc/wireguard/wg0.conf
sudo systemctl enable --now wg-quick@wg0
```

If the relay has a firewall, open UDP port 51820 now (step 3). Then check **at home** with
`sudo wg show`: it must say `latest handshake`, a few seconds ago. If it does not, the
firewall or one of the keys is wrong. (`ping` from the relay to home stays silent; the
`PostUp` lines above do that.)

## 2. At home: open Wabi to the link only

Add these two lines to `.env` in the Wabi folder. Remove other `WABI_PORT_OUT` and
`WABI_TRUSTED_PROXIES` lines first.

```dotenv
WABI_PORT_OUT=10.213.49.2:3001
WABI_TRUSTED_PROXIES=10.213.49.1/32
```

The first opens Wabi's port on the private link's address only, so it is shut on your
internet address and `http://localhost:3001` no longer answers. (A computer on your own home
network that is set up for it can still reach it. It cannot pretend to be another visitor.) The second says that only the relay may tell
Wabi who a visitor is. Keep the `/32`: it means this one address. With a whole range there,
anybody on the link could pretend to be any visitor.

Docker cannot open the port before the link exists, so make it wait for the link when the
machine starts:

```bash
sudo mkdir -p /etc/systemd/system/docker.service.d
printf '[Unit]\nWants=wg-quick@wg0.service\nAfter=wg-quick@wg0.service\n' | sudo tee /etc/systemd/system/docker.service.d/after-wireguard.conf
sudo systemctl daemon-reload
```

Then, in the Wabi folder:

```bash
docker compose up -d
curl http://10.213.49.2:3001/readyz
```

The last command must answer `{"engine":"ready","status":"ok"}`.

This set-up uses only `docker-compose.yml` at home. The compose file for a proxy on the
same machine is not for this guide. If you use `scripts/launch.sh`, leave `FRONT_DOOR` out
and put `CALLS=external_turn` in `wabi.config`, so that it starts no call relay at home. When
the file `frontend/.env` does not exist yet, it writes only that one. With `--reconfigure` it writes
`.env` again: it keeps every line that it does not write itself, the lines of this guide and the
server's keys too, and saves your old file as `.env.bak-<time>`. Lines that it does write, such as
`FRONTEND_URL`, `PUBLIC_URL`, `PLUGINS_ENABLED`, `SFU_PROVIDER`, `LIVEKIT_URL` and
`WEBHOOK_ALLOWED_HOSTS`, it sets from `wabi.config`, or else back to the default, also when you
had filled them in by hand. It names them, and the old values are in that copy. It makes a new
`JWT_SECRET`, so everybody signs in again, unless `WABI_JWT_KEY` is set.

## 3. On the relay: the firewall

Open these and nothing else. If your provider has a firewall page, set the same there.

```bash
sudo apt install -y ufw
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443
sudo ufw allow 51820/udp
sudo ufw enable
```

`OpenSSH` comes first so that you do not lock yourself out. If you reach the machine on
another SSH port, allow that port instead.

## 4. On the relay: Caddy

Caddy answers for your domain, gets the HTTPS certificate by itself, and passes everything
on to home. Copy `Caddyfile.proxy` from the Wabi folder to the relay, or get the whole
repository, which step 5 needs too:

```bash
sudo apt install -y git
git clone https://github.com/AzureFoxStudios/wabi.git
cd wabi
```

Then choose **one** of these.

**With Docker** ([how to install it](https://docs.docker.com/engine/install/)):

```bash
sudo docker run -d --name wabi-relay-caddy --restart unless-stopped --network host \
  -e WABI_PROXY_DOMAIN=wabi.example \
  -e WABI_UPSTREAM=10.213.49.2:3001 \
  -v "$PWD/Caddyfile.proxy:/etc/caddy/Caddyfile:ro" \
  -v wabi-caddy-data:/data -v wabi-caddy-config:/config \
  docker.io/library/caddy:2
```

`--network host` lets Caddy see each visitor's own address, also over IPv6.

**With the caddy package** (Ubuntu 24.04 or newer; 22.04 has no such package):

```bash
sudo apt install -y caddy
sudo cp Caddyfile.proxy /etc/caddy/Caddyfile
sudo mkdir -p /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironment=WABI_PROXY_DOMAIN=wabi.example\nEnvironment=WABI_UPSTREAM=10.213.49.2:3001\n' | sudo tee /etc/systemd/system/caddy.service.d/wabi.conf
sudo systemctl daemon-reload
sudo systemctl restart caddy
```

Open `https://wabi.example`. The first visit can take a minute while Caddy gets the
certificate. `502` means Caddy works but home does not answer: look at steps 1 and 2. For
anything else, read `sudo docker logs wabi-relay-caddy` or `sudo journalctl -u caddy`.

## 5. Calls (optional)

Calls work without this step: when two people cannot reach each other directly, the call
goes through Wabi itself, and so through the relay and your home line. A call relay
(coturn) on the rented machine takes that load off your home line.

**On the relay**, with Docker, in the `wabi` folder, make a `.env` with these three lines:

```dotenv
TURN_EXTERNAL_IP=203.0.113.10
TURN_REALM=wabi.example
TURN_HMAC_KEY=<what `openssl rand -hex 32` prints>
```

```bash
sudo docker compose --profile turn up -d --build coturn
```

Open TCP and UDP port 3478 and UDP ports 49160 to 49200 on your provider's firewall page.
Ports that Docker opens itself, like these, go past `ufw`.

**At home**, add to `.env`, with the **same** key, and run `docker compose up -d`:

```dotenv
WABI_TURN_ENABLED=true
WABI_TURN_URI=turn:203.0.113.10:3478
WABI_TURN_SECRET=<the same key>
```

Then prove that it works: [TURN_SETUP.md](TURN_SETUP.md#prove-traffic-not-merely-startup).

## What this hides, and what it does not

- **Your home address is not in DNS, and somebody who only opens the site does not see
  it.** It can still come out:
  - Wabi itself fetches things from the internet: the link preview of a posted link,
    pictures through its image proxy, and any other outgoing call it makes. Those requests
    come from your home address. A member who posts a link to a site they control can learn
    it.
  - A web app that you build on the home machine with `VITE_TURN_SERVER` set to your home
    address shows that address to everyone who loads the app. The normal Docker build does
    not read that setting. Earlier versions of `scripts/launch.sh` wrote it into
    `frontend/.env`. The script no longer does, and warns when the line is still there. So look
    there before you build the app by hand.
  - In a direct call, people's own devices show each other their addresses. If you call from
    the same home, that is your home address.
  - Old DNS records of your domain are kept by public archives.
- **The relay can read the web traffic.** HTTPS ends there. Whoever controls that machine,
  its hosting company included, can read and change what passes, except what the app itself
  encrypts. Wabi's message encryption is experimental: nobody independent has checked it,
  and it is not proof against the people who run the server. Keep the relay updated, and
  protect its login as you would your home server's.
- Passing the encrypted HTTPS traffic through unopened is possible, but this guide does not
  set it up.
- **Floods.** A flood of traffic hits the relay and not your home line. Whether the relay
  survives it depends only on what its provider does. Wabi and Caddy add nothing against it.

## Check it from another network

Use a phone on mobile data, not your home Wi-Fi.

1. `https://wabi.example` opens, you can sign in and send a message.
2. `http://<your home address>:3001` and `http://203.0.113.10:3001` do not answer.
3. `nslookup wabi.example` names the relay and not your home.
4. Visitors are told apart: on the phone, type a wrong password for a made-up name six
   times, until it says to wait. Type the same name and a wrong password once on a computer
   at home: it must say the password is wrong, not that you have to wait. If both must wait,
   Wabi sees one address for everybody: check `WABI_TRUSTED_PROXIES` in step 2. Do not ban
   any address before this works, because the ban would lock everybody out, you included.
5. Restart the home machine. The site must come back without your help.
6. If you set up calls (section 5): two people on two home networks call each other.
