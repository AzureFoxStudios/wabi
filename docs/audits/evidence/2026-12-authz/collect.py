#!/usr/bin/env python3
"""Rebuild audit rows, findings and lead verdicts from workflow journals.

Usage: collect.py <out_dir> <journal.jsonl> [<journal.jsonl> ...] [-v]

The workflow scripts return only a compact summary. The full structured
output of every agent is in each run's journal.jsonl, one line per agent:
a {"type": "started", "agentId", "label"} line, then a {"type": "result",
"agentId", "result"} line when it finishes. Labels used by the audit:

    adjudicate:<unit>        rows + findings for one unit of entry points
    verify:<unit>#<n>        single-agent verdict on unit finding n
    refute:/attack:/judge:/check:<unit>#<n>   the earlier three-agent form
    verify:<group>           verdicts on a group of leads (no '#')
    sweep:<lens>:r<round>    findings from one whole-server sweep
    triage:sweeps            which sweep findings repeat earlier ones or are fixed
    notes:<n>                decisions on a slice of the hardening and design notes
    rows:uncertain           resolution of the rows first judged UNCERTAIN
    review:<unit>            problems an independent reader found in the fix commits
    rverify:<unit>#<n>       second reader's verdict on one such problem
    repair:<task>            the repair of confirmed problems

Finding ids are "<unit>#<n>" in the order the finder returned them.

A unit finding that restates a lead (L01-L28) is not verified twice: it
takes the lead's verdict and gets a "same_as" field naming the lead.

Example addresses from private ranges that agents used in reproductions
(a made-up LAN client, a made-up proxy hop) are rewritten to the
documentation range 192.0.2.0/24, as scripts/security/private_details_check.py
asks. The range boundaries themselves and the cloud metadata address are
kept, because a finding about which destinations to refuse has to name them,
and so are the two examples listed in KEPT_ADDRESSES.
"""
import collections
import ipaddress
import json
import pathlib
import re
import sys

SAME_AS_LEAD = {
    'albums#1': 'L24', 'albums#2': 'L25', 'albums#4': 'L26',
    'sio-messages#1': 'L10', 'sio-groups#1': 'L10',
    'sio-media-reactions-signaling-2#1': 'L01',
    'sio-voice-moderation-breakout#1': 'L12',
    'sio-game#1': 'L22',
}
LEAD_STATUS = {'real': 'confirmed', 'real-but-deliberate': 'confirmed-deliberate', 'not-real': 'rejected'}

PRIVATE_NETS = [ipaddress.ip_network(n) for n in ('10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16')]
# 10.0.0.1 and 10.0.0.5 are the example peer and internal host of findings whose
# point is that the address is private (a TURN peer coturn must refuse, an
# internal-host URL); moving them to 192.0.2.0/24 would change what they test.
KEPT_ADDRESSES = {str(a) for n in PRIVATE_NETS for a in (n.network_address, n.broadcast_address)} | {'169.254.169.254', '10.0.0.1', '10.0.0.5'}


def scrub(text):
    def repl(m):
        try:
            ip = ipaddress.ip_address(m.group(0))
        except ValueError:
            return m.group(0)
        if m.group(0) in KEPT_ADDRESSES or not any(ip in n for n in PRIVATE_NETS):
            return m.group(0)
        return '192.0.2.' + m.group(0).rsplit('.', 1)[1]
    # The lookahead allows a full stop after the address (the end of a
    # sentence) but not a fifth number, which would make it a version string.
    text = re.sub(r'(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)', repl, text)
    # Agents quote where they worked and which tool wrote a commit trailer.
    # Neither belongs in the repository: paths become repository-relative or a
    # placeholder, and tool names are dropped.
    text = re.sub(r'/tmp/claude-\d+/s/\d+/scratchpad', '<scratch>', text)
    text = re.sub(r'/tmp/claude-\d+/[A-Za-z0-9_-]+/[0-9a-f-]{20,}', '<session-dir>', text)
    text = re.sub(r'/root/\.claude/projects/[A-Za-z0-9_-]+/[0-9a-f-]{20,}', '<session-dir>', text)
    text = re.sub(r'/home/user/wabi/', '', text)
    text = re.sub(r'/home/user/wabi\b', '<repo>', text)
    text = re.sub(r'Claude\s+(?:Opus|Fable|Sonnet|Haiku)(?:\s+\d+(?:\.\d+)?)?', '[tool name removed]', text)
    text = re.sub(r'\b(?:Opus|Fable|Sonnet|Haiku)\s+\d+\.\d+', '[tool name removed]', text)
    text = re.sub(r'\bFable\b', '[tool name removed]', text)
    return text


args = [a for a in sys.argv[1:] if a != '-v']
verbose = '-v' in sys.argv
out_dir = pathlib.Path(args[0])
out_dir.mkdir(parents=True, exist_ok=True)

results = {}
started = set()
for jp in sorted(args[1:]):
    labels = {}
    for line in open(jp):
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if o.get('type') == 'started':
            labels[o['agentId']] = o['label']
            started.add(o['label'])
        elif o.get('type') == 'result':
            label = labels.get(o.get('agentId'))
            if label is not None and isinstance(o.get('result'), dict):
                results[label] = o['result']

rows = {}
findings = []
leads = []
lead_extra = {}
examined = {}


def verdict(f):
    fid = f['id']
    nd = note_decisions.get(fid)
    if nd and not results.get(f'verify:{fid}'):
        f['note_decision'] = nd
        return {'fixed': 'already-fixed', 'escalate': 'escalated-unverified'}.get(nd['decision'], nd['decision']), f['severity']
    if nd:
        f['note_decision'] = nd
    t = triage.get(fid)
    if t and t['decision'] != 'new':
        f['triage'] = t
        if t['decision'] == 'duplicate':
            f['same_as'] = t['of']
        return {'duplicate': 'duplicate', 'fixed': 'already-fixed', 'owner-decided': 'owner-decided'}[t['decision']], f['severity']
    lead = lead_by_id.get(SAME_AS_LEAD.get(fid))
    if lead:
        f['same_as'] = lead['id']
        return LEAD_STATUS.get(lead['verdict'], 'uncertain'), lead['severity']
    v = results.get(f'verify:{fid}')
    if v:
        f['verify'] = v
        if v['verdict'] == 'real':
            return 'confirmed', v['severity']
        if v['verdict'] == 'real-but-deliberate':
            return 'confirmed-deliberate', v['severity']
        if v['verdict'] == 'not-real':
            return 'rejected', 'none'
        return 'uncertain', v['severity']
    if f['class'] != 'vulnerability':
        c = results.get(f'check:{fid}')
        if not c:
            return 'unverified', f['severity']
        f['check'] = c
        if not c['accurate']:
            return 'inaccurate', 'none'
        if c['actually_a_vulnerability']:
            return 'escalated', c['severity']
        return ('accurate-known' if c['deliberate_or_known'] else 'accurate'), c['severity']
    r, a, j = (results.get(f'{k}:{fid}') for k in ('refute', 'attack', 'judge'))
    if not r or not a:
        return 'unverified', f['severity']
    f['refute'], f['attack'], f['judge'] = r, a, j
    if not r['refuted'] and a['exploitable']:
        sev = r['corrected_severity'] if a['severity'] == 'none' else a['severity']
        return ('confirmed-deliberate' if r['deliberate'] else 'confirmed'), sev
    if r['refuted'] and not a['exploitable']:
        return 'rejected', 'none'
    if not j:
        return 'disputed', f['severity']
    if j['real']:
        return ('confirmed-deliberate' if j['deliberate'] else 'confirmed'), j['severity']
    return 'rejected', 'none'


for label in sorted(results):
    res = results[label]
    kind, _, rest = label.partition(':')
    if kind == 'adjudicate':
        rows[rest] = {'rows': res['rows'], 'other_observations': res.get('other_observations', [])}
        for i, f in enumerate(res['findings'], 1):
            findings.append(dict(f, id=f'{rest}#{i}', unit=rest, source='unit'))
    elif kind == 'verify' and '#' not in rest and 'leads' in res:
        for lead in res['leads']:
            leads.append(dict(lead, group=rest))
        lead_extra[rest] = res.get('extra', [])
    elif kind == 'sweep':
        lens = rest.split(':')[0]
        examined.setdefault(lens, []).extend(res.get('examined', []))

for lens in sorted({l.split(':')[1] for l in results if l.startswith('sweep:')}):
    n = 0
    for rnd in (1, 2, 3):
        res = results.get(f'sweep:{lens}:r{rnd}')
        if not res:
            break
        for f in res['findings']:
            n += 1
            findings.append(dict(f, id=f'{lens}#{n}', unit=f'lens:{lens}', source='lens', round=rnd))
        if not res['findings']:
            break

lead_by_id = {l['id']: l for l in leads}
triage = {t['id']: t for t in (results.get('triage:sweeps') or {}).get('items', [])}
note_decisions = {}
for label, res in results.items():
    if label.startswith('notes:'):
        for item in res.get('items', []):
            note_decisions[item['id']] = item
for f in findings:
    f['status'], f['final_severity'] = verdict(f)

leads.sort(key=lambda l: l['id'])
(out_dir / 'rows.json').write_text(scrub(json.dumps(rows, indent=1, sort_keys=True)))
(out_dir / 'findings.json').write_text(scrub(json.dumps(findings, indent=1)))
(out_dir / 'leads.json').write_text(scrub(json.dumps({'leads': leads, 'extra': lead_extra}, indent=1, sort_keys=True)))
if results.get('rows:uncertain'):
    (out_dir / 'uncertain.json').write_text(scrub(json.dumps(results['rows:uncertain'], indent=1, sort_keys=True)))
review = []
for label in sorted(results):
    if label.startswith('review:'):
        unit = label.split(':', 1)[1]
        for i, f in enumerate(results[label]['findings'], 1):
            fid = f'{unit}#{i}'
            review.append(dict(f, id=fid, unit=unit, verify=results.get(f'rverify:{fid}')))
repairs = {label.split(':', 1)[1]: results[label] for label in sorted(results) if label.startswith('repair:')}
if review:
    (out_dir / 'review.json').write_text(scrub(json.dumps({'problems': review, 'repairs': repairs}, indent=1, sort_keys=True)))
    rc = collections.Counter((p['verify'] or {}).get('verdict', 'unverified') for p in review)
    print(f"fix review: {len(review)} problems {dict(rc)}; {len(repairs)} repair tasks done")
if examined:
    (out_dir / 'examined.json').write_text(scrub(json.dumps(examined, indent=1, sort_keys=True)))

# Files in the results folder that other scripts wrote from the same journals
# (plans, fix results, question lists) get the same scrub.
for other in sorted(out_dir.glob('*.json')):
    before = other.read_text()
    after = scrub(before)
    if after != before:
        json.loads(after)
        other.write_text(after)

vc = collections.Counter(r['verdict'] for u in rows.values() for r in u['rows'])
print(f"units {len(rows)}  rows {sum(len(u['rows']) for u in rows.values())}  verdicts {dict(vc)}")
sc = collections.Counter((f['class'], f['status']) for f in findings)
print(f"findings {len(findings)}: " + ', '.join(f"{c}/{s} {n}" for (c, s), n in sorted(sc.items())))
lc = collections.Counter(l['verdict'] for l in leads)
print(f"leads {len(leads)}: {dict(lc)}")
pending = sorted(l for l in started if l not in results)
print(f"agents started without a result: {len(pending)}")
if verbose:
    for l in pending:
        print('   ', l)
