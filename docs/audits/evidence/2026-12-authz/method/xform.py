"""Write private example IPv4 addresses with an x in the third place, so collect.py's scrub
(which rewrites them to 192.0.2.x) cannot change what a sentence says. Kept addresses stay."""
import ipaddress, re
PRIVATE_NETS = [ipaddress.ip_network(n) for n in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16')]
KEPT = {str(a) for n in PRIVATE_NETS for a in (n.network_address, n.broadcast_address)} | {'169.254.169.254', '10.0.0.1', '10.0.0.5'}
RX = re.compile(r'(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)')
count = [0]
def xtext(s):
    def repl(m):
        try: ip = ipaddress.ip_address(m.group(0))
        except ValueError: return m.group(0)
        if m.group(0) in KEPT or not any(ip in n for n in PRIVATE_NETS): return m.group(0)
        a = m.group(0).split('.'); count[0] += 1
        return '%s.%s.x.%s' % (a[0], a[1], a[3])
    return RX.sub(repl, s)
def xform(o):
    if isinstance(o, str): return xtext(o)
    if isinstance(o, list): return [xform(x) for x in o]
    if isinstance(o, dict): return {k: xform(v) for k, v in o.items()}
    return o
