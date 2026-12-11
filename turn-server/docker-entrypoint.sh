#!/bin/sh
set -e
umask 077
mkdir -p /var/log/turnserver

# A TURN shared secret must be operator-generated; a known default would let
# anyone mint TURN credentials for this server.
if [ -z "${TURN_HMAC_KEY:-}" ]; then
    echo "ERROR: TURN_HMAC_KEY is not set. Generate one and put it in .env:" >&2
    echo "  openssl rand -base64 32" >&2
    exit 1
fi

# Validate selected infrastructure before writing any generated configuration.
# In particular, never advertise a baked-in IP from an earlier deployment or
# allow an environment value to inject extra coturn directives.
python3 - /etc/coturn/turnserver.conf.template /etc/coturn/turnserver.conf <<'PYCODE'
import ipaddress, os, re, sys

def fail(message):
    raise SystemExit("ERROR: " + message)

def scalar(name, default=None):
    value = os.environ.get(name, default)
    if not value or any(ord(c) < 33 or ord(c) > 126 or c in '#\\"' for c in value):
        fail(name + " must be a nonempty scalar without whitespace or config delimiters")
    return value

external_ip = scalar("TURN_EXTERNAL_IP")
parts = external_ip.split('/')
if len(parts) not in (1, 2):
    fail("TURN_EXTERNAL_IP must be an IP address or a public/private IP pair")
try:
    addresses = [ipaddress.ip_address(part) for part in parts]
except ValueError:
    fail("TURN_EXTERNAL_IP must contain valid IP addresses")
if any(address.is_unspecified or address.is_multicast for address in addresses) or len({address.version for address in addresses}) != 1:
    fail("TURN_EXTERNAL_IP must contain usable same-family IP addresses")

values = {
    "TURN_EXTERNAL_IP": external_ip,
    "TURN_REALM": scalar("TURN_REALM", "localhost"),
    "TURN_HMAC_KEY": scalar("TURN_HMAC_KEY"),
}

# The template refuses private and internal peers. The operator may reopen
# chosen private addresses only; anything else stops coturn before the last
# good file is overwritten.
PEER_MESSAGE = ("TURN_ALLOWED_PEER_IPS may list only private addresses or ranges "
                "(10.x, 172.16-31.x, 192.168.x, 100.64-127.x, fc00::/7), separated by commas")
PRIVATE_PEER_NETWORKS = [ipaddress.ip_network(n) for n in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7")]

def peer_address(text):
    if not text or not re.fullmatch(r"[0-9A-Fa-f.:]+", text):
        fail(PEER_MESSAGE)
    try:
        return ipaddress.ip_address(text)
    except ValueError:
        fail(PEER_MESSAGE)

def private_network(address):
    for network in PRIVATE_PEER_NETWORKS:
        if address.version == network.version and address in network:
            return network
    fail(PEER_MESSAGE)

allowed_peers = []
raw_peers = os.environ.get("TURN_ALLOWED_PEER_IPS", "")
if any(ord(c) < 32 or ord(c) > 126 for c in raw_peers):
    fail(PEER_MESSAGE)
if raw_peers.strip():
    for item in raw_peers.split(","):
        item = item.strip()
        ends = item.split("-")
        if len(ends) not in (1, 2):
            fail(PEER_MESSAGE)
        addresses = [peer_address(end) for end in ends]
        if len({a.version for a in addresses}) != 1 or addresses[0] > addresses[-1]:
            fail(PEER_MESSAGE)
        # Both ends in the same private range, so every address between is too.
        if len({private_network(a) for a in addresses}) != 1:
            fail(PEER_MESSAGE)
        allowed_peers.append("-".join(str(a) for a in addresses))

with open(sys.argv[1]) as template:
    text = template.read()

def repl(m):
    name = m.group(1)
    if name not in values:
        fail("TURN template contains an unsupported placeholder")
    return values[name]

rendered = re.sub(r"\$\{(\w+)(?::-[^}]*)?\}", repl, text)
if allowed_peers:
    if not rendered.endswith("\n"):
        rendered += "\n"
    rendered += "".join("allowed-peer-ip=" + peer + "\n" for peer in allowed_peers)
with open(sys.argv[2], "w") as output:
    output.write(rendered)
PYCODE

exec turnserver -c /etc/coturn/turnserver.conf "$@"
