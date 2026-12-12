#!/usr/bin/env python3
"""Apply exact edit operations to an integrated plan.

usage: apply_ops.py INPUT.json OPS.json OUT.json

INPUT.json holds {"integrated": {...}} (tasks plus plan-level lists).
OPS.json holds a list of operations. Every operation must apply exactly, or the
whole run fails and names the operation; nothing is written then.

An operation:
  target   "task" (then task_id names the record) or "plan" (a top-level field)
  field    the field to change
  kind     replace       string field: `old` occurs exactly once, becomes `new`
           append        string field: `new` is added at the end
           set           the field becomes `value`; `old_value` must equal the
                         current value (use null when the field does not exist)
           list_replace  list of strings: exactly one item contains `old`,
                         exactly once; in it `old` becomes `new`
           list_append   list field: `value` is added at the end (created if absent)
           list_remove   list field: the one item equal to `old` is removed
"""
import copy, json, sys

def fail(i, op, why):
    sys.exit('OP %d FAILED (%s): %s\n%s' % (i, why, op.get('implements', ''), json.dumps(op)[:700]))

def main():
    src = json.load(open(sys.argv[1]))['integrated']
    ops = json.load(open(sys.argv[2]))
    if isinstance(ops, dict):
        ops = ops['ops']
    out = copy.deepcopy(src)
    tasks = {t['id']: t for t in out['tasks']}
    for i, op in enumerate(ops):
        if op['target'] == 'task':
            if op.get('task_id') not in tasks:
                fail(i, op, 'no such task')
            holder = tasks[op['task_id']]
        elif op['target'] == 'plan':
            holder = out
        else:
            fail(i, op, 'target must be task or plan')
        f, k = op['field'], op['kind']
        cur = holder.get(f)
        if k == 'replace':
            if not isinstance(cur, str): fail(i, op, 'field is not a string')
            n = cur.count(op['old'])
            if n != 1: fail(i, op, '`old` occurs %d times, not once' % n)
            holder[f] = cur.replace(op['old'], op['new'])
        elif k == 'append':
            if not isinstance(cur, str): fail(i, op, 'field is not a string')
            holder[f] = cur + op['new']
        elif k == 'set':
            if cur != op.get('old_value'): fail(i, op, 'old_value does not equal the current value')
            holder[f] = op['value']
        elif k == 'list_replace':
            if not isinstance(cur, list): fail(i, op, 'field is not a list')
            hits = [j for j, x in enumerate(cur) if isinstance(x, str) and op['old'] in x]
            if len(hits) != 1: fail(i, op, '`old` is in %d items, not one' % len(hits))
            if cur[hits[0]].count(op['old']) != 1: fail(i, op, '`old` occurs more than once in the item')
            cur[hits[0]] = cur[hits[0]].replace(op['old'], op['new'])
        elif k == 'list_append':
            if cur is None: holder[f] = cur = []
            if not isinstance(cur, list): fail(i, op, 'field is not a list')
            cur.append(op['value'])
        elif k == 'list_remove':
            if not isinstance(cur, list): fail(i, op, 'field is not a list')
            hits = [j for j, x in enumerate(cur) if x == op['old']]
            if len(hits) != 1: fail(i, op, '%d items equal `old`, not one' % len(hits))
            del cur[hits[0]]
        else:
            fail(i, op, 'unknown kind')
    json.dump({'integrated': out}, open(sys.argv[3], 'w'), indent=1, ensure_ascii=False)
    print('applied %d operations; %d tasks' % (len(ops), len(out['tasks'])))

main()
