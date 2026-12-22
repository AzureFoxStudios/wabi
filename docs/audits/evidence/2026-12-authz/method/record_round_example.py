"""Record build part 8c6 (run wf_e94af232-030): results into the evidence files, its fourteen ids to already_built.
Dry run by default; "write" writes. Do not run twice with "write"."""
import json, sys
sys.path.insert(0, 'SCRATCH_DIR')
import xform
R = '/home/user/wabi/docs/audits/evidence/2026-12-authz/results/'
SP = 'SCRATCH_DIR/'
RUN = 'wf_e94af232-030'
WRITE = len(sys.argv) > 1 and sys.argv[1] == 'write'
res = xform.xform(json.load(open(SP + '8c6-results.json')))
assert len(res) == 40, len(res)
fx = json.load(open(R + 'fix-results.json'))
rv = json.load(open(R + 'round8-reviews.json'))
nf = nr = 0
for lab, r in res.items():
    key = f"{RUN}/{lab}"
    if lab.startswith(('fix8:', 'repair8:', 'prove8:')):
        assert key not in fx, key
        fx[key] = r; nf += 1
    elif lab.startswith(('review8:', 'rverify8:', 'docs8:')):
        assert key not in rv, key
        rv[key] = r; nr += 1
    else:
        raise SystemExit('unexpected label ' + lab)
b = json.load(open(R + 'round8-build-order.json'))
NOT_TRIED = "Not tried in Docker, with a real coturn in a container or with a real call"
BUILT = {
    'test-breakout-close-socket-timeout-under-load': "built in round 8c6 (087bd9c; more waits moved under the same deadline in db21568): test code only. The cause was slowness, not a missing event: creating breakouts makes about fourteen durable writes under the membership gate before it answers, and the test's 3 second limit per poll was too short under disk load. Waits for an event now share one 10 second deadline, and a test pins that a missing event still fails. The slowness itself was recorded, not changed",
    'f3c-relay-test-names-every-deny-line': "built in round 8c6 (883c351): test only. The relay test checks every deny and allow line the way coturn 4.6.2's source reads it, and that no line refuses a public example address",
    'f3c-relay-ipv6-forms-of-denied-ranges': "built in round 8c6 (bef8c22): the relay's template also refuses the IPv4-mapped, IPv4-compatible and NAT64 well-known-prefix spellings of the refused IPv4 ranges. Checked against a model of coturn's source, and a scratch coturn 4.6.1 read every line; no real allocation was tried. Not covered: the unspecified IPv6 address, the IPv4-compatible spelling of the 0/8 range, and the local NAT64 prefix (owner question N7)",
    'f3c-relay-allowed-peer-ipv6-forms-stay-refused': "no change was needed; pinned by a test in round 8c6 (b018f20)",
    'f3c-relay-docs-ipv6-forms-and-log-check': "built in round 8c6 (210cb60); docs and a wording test only",
    'f3d-relay-test-model-maps-own-public-address': "built in round 8c6 (41c9c4b): test only. The relay test models how coturn maps a peer equal to its own public address onto its own relay address",
    'f3d-relay-entrypoint-allows-own-container-address': "built in round 8c6 (50f8b97): at start the bundled relay allows its own container address, and only when it has one non-loopback address, no other program listening over TCP, no other UDP socket and one IPv4 public address; any doubt leaves those calls refused, says why in the log and never stops coturn. This is side (a) of owner question N2, built as the F3 repair; the owner has not answered N2. Checked by a test that renders the configuration only. " + NOT_TRIED,
    'f3d-relay-docs-relay-to-relay-after-repair': "built in round 8c6 (00e1805); docs and a wording test only",
    'f3c-launch-relay-refusal-hides-the-address': "built in round 8c6 (5e9eefc): launch.sh never prints the value of a relay line it refuses",
    'f3c-launch-read-relay-lines-like-compose': "built in round 8c6 (deb0445, repaired in a62e2b0): launch.sh reads relay lines every way an env-file reader may, and when it cannot be sure it warns by key name and goes on. Not compared with a real Docker Compose",
    'f3c-launch-relay-checks-before-it-writes': "built in round 8c6 (cdc3166): launch.sh checks every relay value before it writes any relay line",
    'f3c-launch-outside-relay-secret-wording': "built in round 8c6 (2108b6e, repaired in 701e532): launch.sh tells an operator whose relay address points elsewhere that its secret must match the server's",
    'f3c-launch-relay-uri-cases-shared-with-server': "built in round 8c6 (50efa87): test only. The shell check and the server's parser read one shared list of relay address cases",
    'f3c-launch-docs-relay-reading-and-deploy-clean': "built in round 8c6 (0175b24, repaired in 25b2e7d); docs and wording tests only. The sentence about scripts/deploy-clean.sh is interim until owner question N5 is answered",
}
r8c = b['rounds'][0]
assert r8c['name'] == '8c'
assert r8c['ids'][:14] == list(BUILT), r8c['ids'][:14]
r8c['ids'] = r8c['ids'][14:]
for i, why in BUILT.items():
    assert i not in b['already_built'], i
    b['already_built'][i] = why
T = b['tasks']
pos = {}; n = 0
for r in b['rounds']:
    for i in r['ids']:
        assert i not in pos and i in T, i
        pos[i] = n; n += 1
bad = [(i, d) for i in pos for d in T[i].get('depends_on', []) if d not in b['already_built'] and (d not in pos or pos[d] >= pos[i])]
assert not bad, bad
held = list(b['held'].keys())
assert not [i for i in held if i in pos]
b['about'] += (" Build round 8c6 (run wf_e94af232-030, 12 December) built the first fourteen ids of round 8c: the test that had "
               "timed out, the relay's deny list in its IPv6 spellings, the repair for calls where both people need the relay, "
               "and the launch.sh repairs. They are under already_built.")
print('fix-results +', nf, 'reviews +', nr, '| x-formed', xform.count[0], '| rounds', [(r['name'], len(r['ids'])) for r in b['rounds']],
      'built', len(b['already_built']), 'held', len(held), 'tasks', len(T))
print('8c now:', r8c['ids'])
p = '/home/user/wabi/docs/plans/2026-12-08-authorization-adjudication.md'
s = open(p).read()
old = ("- The build order now holds 413 task records: rounds 8c 33, 8d 54, 8e 65, 8f 84, 8g 4, 8h 13, 8i 12, 8j 12, 8k 9, 8l 7, 8m 9; "
       "28 held; 81 built (the eight tasks of build round 8c3, the ten of build round 8c4 and the ten of build round 8c5 among them; "
       "the 26 tasks merged on 12 December from the repair plans and the timed-out test are at the front of 8c;")
new = ("- The build order now holds 413 task records: rounds 8c 19, 8d 54, 8e 65, 8f 84, 8g 4, 8h 13, 8i 12, 8j 12, 8k 9, 8l 7, 8m 9; "
       "28 held; 95 built (the eight tasks of build round 8c3, the ten of build round 8c4, the ten of build round 8c5 and the "
       "fourteen of build round 8c6 among them; the twelve repair tasks still to build, for the Windows script and private access, "
       "are at the front of 8c;")
assert s.count(old) == 1, s.count(old)
if WRITE:
    open(R + 'fix-results.json', 'w').write(json.dumps(fx, indent=1, ensure_ascii=False) + '\n')
    open(R + 'round8-reviews.json', 'w').write(json.dumps(rv, indent=1, ensure_ascii=False) + '\n')
    open(R + 'round8-build-order.json', 'w').write(json.dumps(b, indent=1, ensure_ascii=False) + '\n')
    open(p, 'w').write(s.replace(old, new))
    print('written')
