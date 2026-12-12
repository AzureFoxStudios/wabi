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
python3 - /etc/coturn/turnserver.conf.template /etc/coturn/turnserver.conf /proc <<'PYCODE'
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

def own_relay_address():
    # coturn treats traffic to its own public address as traffic to its own
    # relay address (coturn 4.6.2 ns_turn_msg.c, mainrelay.c). Allow that one
    # address only when this relay is alone in its network; any doubt keeps it
    # refused. Never stops coturn.
    if len(sys.argv) < 4 or "/" in external_ip:
        return None, None  # tests without /proc; a pair: coturn allows its private part itself
    if ipaddress.ip_address(external_ip).version != 4:
        return None, "the public address is IPv6, which this check does not handle"
    try:
        proc, local, last = sys.argv[3], set(), None
        with open(os.path.join(proc, "net", "fib_trie")) as trie:
            for line in trie:
                item = line.strip()
                if item.startswith("|--"):
                    last = item[3:].strip()
                elif item == "/32 host LOCAL" and last:
                    local.add(ipaddress.IPv4Address(last))
        local = {a for a in local if not a.is_loopback}
        if len(local) != 1:
            return None, "the relay has %d addresses of its own, so it may share this machine's network" % len(local)
        own = local.pop()
        if own.is_unspecified or own.is_multicast or own.is_link_local:
            return None, "the relay's own address is not a usable one"
        # Any other program listening (TCP) or receiving (UDP) on a
        # non-loopback address means the relay is not alone.
        for name, listening_only in (("tcp", True), ("tcp6", True), ("udp", False), ("udp6", False)):
            path = os.path.join(proc, "net", name)
            if not os.path.exists(path):
                continue
            with open(path) as table:
                for row in table.read().splitlines()[1:]:
                    cols = row.split()
                    if listening_only and cols[3] != "0A":
                        continue
                    raw = bytes.fromhex(cols[1].split(":")[0])
                    if len(raw) == 4:
                        addr = ipaddress.IPv4Address(raw[::-1])
                    else:
                        addr = ipaddress.IPv6Address(b"".join(raw[i:i+4][::-1] for i in range(0, 16, 4)))
                        addr = addr.ipv4_mapped or addr
                    if not addr.is_loopback:
                        return None, "another program already listens or receives here, so the relay is not alone in its network"
        return own, None
    except Exception:
        return None, "the relay could not read its own network address"

own, reason = own_relay_address()
if own is not None:
    if str(own) not in allowed_peers:
        allowed_peers.append(str(own))
    print("coturn: calls where both people need this relay are allowed: it may pass them to its own address %s." % own, file=sys.stderr)
elif reason:
    print("coturn: calls where both people need this relay will be refused (%s). Other relayed calls are not affected. See docs/deployment/TURN_SETUP.md." % reason, file=sys.stderr)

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
