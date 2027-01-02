// A trace in words: what the main thread did by itself, who made it lay out or style the page in between, and why so much was styled.
const place = (f) => `${f.functionName || '(anonymous)'} ${String(f.url).replace(/^.*\/src\//, '').replace(/\?.*$/, '').split('/').slice(-2).join('/')}:${(f.lineNumber ?? 0) + 1}`;
const top = (map, n) => Object.entries(map).sort((a, b) => b[1].ms - a[1].ms || b[1].n - a[1].n).slice(0, n);
export function explain(name, events, profile) {
  const thread = {}; for (const e of events) if (e.name === 'UpdateLayoutTree') thread[`${e.pid} ${e.tid}`] = (thread[`${e.pid} ${e.tid}`] ?? 0) + 1;
  const main = Object.entries(thread).sort((a, b) => b[1] - a[1])[0]?.[0];
  const all = events.filter((e) => e.ph === 'X' && `${e.pid} ${e.tid}` === main).sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  const self = {}, stack = [], forced = {}, count = {};
  for (const e of all) {
    while (stack.length && stack.at(-1).ts + stack.at(-1).dur <= e.ts) stack.pop();
    const up = stack.at(-1); if (up) up.inner = (up.inner ?? 0) + (e.dur ?? 0);
    stack.push(e); e.dur ??= 0;
    if (/^(Layout|UpdateLayoutTree)$/.test(e.name)) {
      const frames = e.args?.beginData?.stackTrace ?? e.args?.stackTrace; const by = frames?.length ? frames.slice(0, 3).map(place).join(' < ') : 'the browser, once per picture';
      const one = forced[`${e.name === 'Layout' ? 'layout' : 'style '} ${by}`] ??= { n: 0, ms: 0, elements: 0 }; one.n++; one.ms += e.dur / 1000; one.elements += e.args?.elementCount ?? e.args?.beginData?.dirtyObjects ?? 0;
    }
  }
  for (const e of all) { const one = self[e.name] ??= { n: 0, ms: 0 }; one.n++; one.ms += (e.dur - (e.inner ?? 0)) / 1000; }
  console.log(`\n## ${name}: ${Object.entries(self).sort((a, b) => b[1].ms - a[1].ms).slice(0, 12).map(([n, s]) => `${n} ${s.n}x ${s.ms.toFixed(0)}`).join(', ')} ms`);
  for (const [what, s] of top(forced, 9)) console.log(`   ${s.ms.toFixed(0)} ms ${s.n}x ${s.elements} elements: ${what}`);
  const why = {}; for (const e of events) if (/InvalidationTracking$/.test(e.name)) { const d = e.args?.data ?? {}; const key = `${e.name.replace('InvalidationTracking', '')} ${d.reason ?? ''} ${d.extraData ?? ''} ${d.selectorPart ?? ''} ${d.changedClass ?? d.changedAttribute ?? d.changedId ?? d.changedPseudo ?? ''} ${(d.nodeName ?? '').replace(/ id=.[^ ]*|svelte-\w+/g, '').slice(0, 70)}`; (why[key] ??= { n: 0, ms: 0 }).n++; }
  for (const [what, s] of [...top(Object.fromEntries(Object.entries(why).filter(([k]) => k.startsWith('Style'))), 12), ...top(Object.fromEntries(Object.entries(why).filter(([k]) => !k.startsWith('Style'))), 5)]) console.log(`   why ${s.n}x ${what}`);
  const stream = {}; for (const e of events) if (/InvalidationTracking$/.test(e.name) && /ml-stream|app-container/.test(e.args?.data?.nodeName ?? '')) { const { frame, nodeId, stackTrace, ...d } = e.args.data; const key = `${e.name} ${JSON.stringify(d).slice(0, 900)}`; stream[key] = (stream[key] ?? 0) + 1; }
  for (const [what, n] of Object.entries(stream).sort((a, b) => b[1] - a[1]).slice(0, process.env.LIST ? 16 : 0)) console.log(`   list ${n}x ${what}`);
  const own = {}, byId = new Map(profile.nodes.map((n) => [n.id, n])); profile.samples.forEach((id, i) => { const key = place(byId.get(id).callFrame); (own[key] ??= { n: 0, ms: 0 }).ms += profile.timeDeltas[i] / 1000; });
  console.log('   js:', top(own, 14).filter(([k]) => !/^\((program|idle)/.test(k)).map(([k, s]) => `${s.ms.toFixed(0)} ${k}`).join(' | '));
}
