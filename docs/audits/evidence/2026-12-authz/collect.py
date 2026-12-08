#!/usr/bin/env python3
"""Rebuild rows and verified findings from workflow journals.

Usage: collect.py <out_dir> <journal.jsonl> [<journal.jsonl> ...]

The workflow scripts return only a compact summary; the full structured
output of every agent is in each run's journal.jsonl. This mirrors the
scripts' own status logic so the two cannot drift silently: finding ids are
"<unit>#<n>" in the order the finder returned them.
"""
import json
import pathlib
import sys
import collections

out_dir = pathlib.Path(sys.argv[1])
out_dir.mkdir(parents=True, exist_ok=True)

labels = {}
results = {}
started = collections.Counter()
for jp in [a for a in sys.argv[2:] if a != "-v"]:
    for line in open(jp):
        o = json.loads(line)
        if o.get('type') == 'started':
            labels[o['agentId']] = o['label']
            started[o['label']] += 1
        elif o.get('type') == 'result':
            label = labels.get(o.get('agentId'))
            if label is None:
                continue
            results[label] = o.get('result')

rows = {}
findings = []
examined = {}
pending = [l for l in started if l not in results]


def verdict(f):
    fid = f['id']
    if f['class'] == 'vulnerability':
        r, a = results.get(f'refute:{fid}'), results.get(f'attack:{fid}')
        j = results.get(f'judge:{fid}')
        f['refute'], f['attack'], f['judge'] = r, a, j
        if not r or not a:
            return 'unverified', f['severity']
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
    c = results.get(f'check:{fid}')
    f['check'] = c
    if not c:
        return 'unverified', f['severity']
    if not c['accurate']:
        return 'inaccurate', 'none'
    if c['actually_a_vulnerability']:
        return 'escalated', c['severity']
    return ('accurate-known' if c['deliberate_or_known'] else 'accurate'), c['severity']


lens_counts = collections.Counter()
for label in sorted(results, key=lambda s: (s.split(':')[0], s)):
    res = results[label]
    if not isinstance(res, dict):
        continue
    kind = label.split(':')[0]
    if kind == 'adjudicate':
        unit = label.split(':', 1)[1]
        rows[unit] = {'rows': res['rows'], 'other_observations': res.get('other_observations', [])}
        for i, f in enumerate(res['findings'], 1):
            f = dict(f, id=f'{unit}#{i}', unit=unit, source='unit')
            findings.append(f)
    elif kind == 'sweep':
        _, lens, rnd = label.split(':')
        examined.setdefault(lens, []).extend(res.get('examined', []))

# lens findings are numbered cumulatively across rounds, in round order
for lens in sorted({l.split(':')[1] for l in results if l.startswith('sweep:')}):
    n = 0
    for rnd in (1, 2, 3):
        res = results.get(f'sweep:{lens}:r{rnd}')
        if not isinstance(res, dict):
            break
        for f in res['findings']:
            n += 1
            findings.append(dict(f, id=f'{lens}#{n}', unit=f'lens:{lens}', source='lens', round=rnd))
        if not res['findings']:
            break

for f in findings:
    f['status'], f['final_severity'] = verdict(f)

(out_dir / 'rows.json').write_text(json.dumps(rows, indent=1))
(out_dir / 'findings.json').write_text(json.dumps(findings, indent=1))
(out_dir / 'examined.json').write_text(json.dumps(examined, indent=1))

vc = collections.Counter(r['verdict'] for u in rows.values() for r in u['rows'])
sc = collections.Counter((f['class'], f['status']) for f in findings)
print(f"units: {len(rows)}  rows: {sum(len(u['rows']) for u in rows.values())}  verdicts: {dict(vc)}")
print(f"findings: {len(findings)}")
for (cls, st), n in sorted(sc.items()):
    print(f"  {cls:16s} {st:22s} {n}")
print(f"agents still running or failed: {len(pending)}")
if '-v' in sys.argv:
    for l in pending:
        print('   pending', l)
