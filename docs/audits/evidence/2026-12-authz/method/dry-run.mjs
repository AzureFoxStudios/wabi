import fs from "fs"
const src = fs.readFileSync(process.argv[2], 'utf8').replace(/^export const meta/m, 'const meta')
let n = 0; const labels = []
function mock(schema, label) {
  if (!schema) return 'text'
  const gen = (s, key) => {
    if (s.enum) return key === 'rule_status' ? ['violates','holds','question','not-applicable'][n % 4] : s.enum[0]
    if (s.type === 'object') { const o = {}; for (const k of Object.keys(s.properties || {})) o[k] = gen(s.properties[k], k); return o }
    if (s.type === 'array') return [gen(s.items, key), gen(s.items, key)]
    if (s.type === 'string') return key === 'commit' ? 'abc1234' : key === 'id' ? `${label}#${++n}` : `${key}-text`
    if (s.type === 'integer') return 1
    if (s.type === 'boolean') return false
    return null
  }
  return gen(schema, '')
}
const agent = async (prompt, opts = {}) => { labels.push(`${opts.label} (${prompt.length} chars, model ${opts.model})`); if (prompt.includes('undefined')) throw new Error('prompt has undefined: ' + opts.label); return mock(opts.schema, opts.label) }
const parallel = async thunks => Promise.all(thunks.map(t => t().catch(e => { console.error('THUNK ERR', e.message); return null })))
const pipeline = async (items, ...stages) => Promise.all(items.map(async (it, i) => { let v = it; try { for (const st of stages) v = await st(v, it, i) } catch (e) { console.error('PIPE ERR', e.message); return null } return v }))
const phase = t => console.log('PHASE', t), log = m => console.log('LOG', m)
const fn = new Function('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', `return (async () => { ${src} })()`)
const out = await fn(agent, parallel, pipeline, phase, log, JSON.parse(fs.readFileSync(process.argv[3], 'utf8')))
console.log(labels.join('\n')); console.log(JSON.stringify(out).slice(0, 900))
