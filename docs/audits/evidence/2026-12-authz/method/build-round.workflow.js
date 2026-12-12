export const meta = {
  name: 'authz-round8-build',
  description: 'Build one round of the owner\'s answers: fixes one at a time with a failing test first, independent review and a sweep, a second reader per problem, repairs, repeat runs, full suite, docs',
  phases: [
    { title: 'Fix', detail: 'one task at a time; each test fails first' },
    { title: 'Review', detail: 'an independent reader per task and one sweep across the round' },
    { title: 'Verify', detail: 'a second reader for every reported problem' },
    { title: 'Repair', detail: 'confirmed problems, one task at a time' },
    { title: 'Prove', detail: 'touched test targets three times, then the full suite' },
    { title: 'Docs', detail: 'the plan, the report and the living docs say what was built' },
  ],
}

const A = args || {}
const NOW = A.now || '2026-12-10'
const BASE = A.base
const ROUND = A.round
const IDS = A.ids || []
const SWEEP = A.sweep || 'every other route, socket event, bot path, terminal-client command or background job that still does what this round\'s tasks were meant to refuse or change'
const LAST_RUN = A.last_run || '1446 passed, 12 failed, 12 ignored'
// args.model names the model for the agents. Empty or 'session' gives no model option, so an agent inherits the session's model.
const DEFAULT_MODEL = ''
const M = (args && args.model) || DEFAULT_MODEL
// args.model 'session' means: give no model option, so an agent inherits the session model (the owner asked for that on 12 Dec).
const MODEL_OPT = (!M || M === 'session') ? {} : { model: M }
// Labels in args.keep_labels finished earlier in the same run under the model named in args.keep_model; they keep that option so a resume reuses their results.
const KEEP_DONE = new Set((args && args.keep_labels) || [])
const KEEP_MODEL = (args && args.keep_model) || ''
// Calls that finished while agents inherited the session model: their options must stay as they were, or a resume would run them again.
const FINISHED_WITHOUT_MODEL = new Set([])
const optFor = label => FINISHED_WITHOUT_MODEL.has(label) ? {} : (KEEP_DONE.has(label) && KEEP_MODEL) ? { model: KEEP_MODEL } : MODEL_OPT
// The proof run and the docs step never finished in round 8b1, so they can follow the session model like every later round.
const LATE_OPT = MODEL_OPT
// The test-run step only runs commands and counts results, so it uses a lighter model. The orchestrator re-counts the totals from the saved log afterwards.
const PROVE_OPT = (args && args.prove_model) ? { model: args.prove_model } : {}
const PLANDOC = '/home/user/wabi/docs/plans/2026-12-08-authorization-adjudication.md'
const REPORT = '/home/user/wabi/docs/audits/2026-12-authorization-adjudication.md'
const ORDER = '/home/user/wabi/docs/audits/evidence/2026-12-authz/results/round8-build-order.json'
const TESTCMD = 'CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo test --locked -p wabi-server --features addons'
if (!BASE || !ROUND || !IDS.length) return { incomplete: 'args need base, round and ids' }
const readTask = id => "python3 -c \"import json;d=json.load(open('" + ORDER + "'));print(json.dumps(d['tasks']['" + id + "'],indent=1))\""

const GROUND = `Context: wabi-server is the Rust (Axum + Socket.IO) backend of Wabi, a self-hosted community chat app; the web client is SvelteKit under frontend/, the desktop shell is src-tauri/. Repo /home/user/wabi (branch claude/bold-pasteur-gfch5s, already checked out), crate core/crates/wabi-server. Time now: ${NOW}. This is build round ${ROUND}; its base commit is ${BASE}.
The owner of the project answered a list of numbered questions about who may do what. THE RECORD OF THOSE DECISIONS is ${PLANDOC}: section "Answers to the numbered questions (owner, 2026-12-10)" (one row per question), the subsection "Choices the agent took where the owner's words left room", and "Rank rule". Read the rows for your question before you start. Where a task text and that record differ, the record wins; a task's "orchestrator_note" carries the owner's later answers and also wins over the rest of the task text.
Tasks were planned by earlier agents and are claims to check against the code, not facts. Every task is in ${ORDER} under "tasks" by id.
Rules (AGENTS.md): never weaken, skip or loosen a permission check or a test to make something pass; no field added, removed or reordered on any record WabiDB persists (postcard records, event payloads, projection rows) unless the task is a stored-record task, and then only through wabidb::format::versioned with golden bytes captured first (docs/architecture/STORAGE_FORMAT.md 7.1, and the wabi-durable-record-change skill under .agents/skills); privacy wording must be true (server-readable is not private; whoever runs the machine can read logs and the database; new-room encryption is experimental, not verified); frontend code uses Svelte 5 runes and the existing screens, and every new string goes into all locale files (frontend/src/lib/i18n/locales). Build exactly what the owner decided: not more, not less.
A new setting is safe by default: when nobody has saved it, it behaves as the record says (the owner's stated default, or today's behaviour); when its file is unreadable or malformed it never widens access; only the rank the record names can change it.`

const WRITE_RULES = `You are the only agent editing source or running cargo right now; read-only agents may be reading the tree.
Test command prefix: ${TESTCMD} (read .agents/skills/wabi-run-tests/SKILL.md first; twelve tests fail only in this sandbox and are listed there). Frontend: cd frontend && bun test --isolate src/lib, bun run check, node scripts/check-i18n.mjs.
Order of work: (1) read the task and check every file:line against the code now; (2) write the regression test and RUN it to see it fail for the right reason before changing production code; quote the failure; (3) make the smallest correct change, covering every entry point the task names; (4) run the test again and the whole touched test target; (5) commit only the files you changed, by explicit path, and push.
If you switch a production check off for a moment to prove a test, restore it with git checkout and never commit it. Leave git status --short empty.
Commit message: a plain-sentence subject, a short body, then exactly these two trailer lines:
(the attribution lines your own session gives you)
Push only to claude/bold-pasteur-gfch5s with plain git push (retry up to 4 times on network errors); never force-push, amend or rebase.`

phase('Fix')
const FIX_SCHEMA = { type: 'object', properties: {
  status: { type: 'string', enum: ['fixed', 'partly', 'blocked', 'not-needed'] },
  commit: { type: 'string' }, test: { type: 'string' },
  failed_before_fix: { type: 'string', description: 'the quoted failure of the new test before the change' },
  what_changed: { type: 'string' },
  files: { type: 'array', items: { type: 'string' } },
  targets_touched: { type: 'array', items: { type: 'string' }, description: 'cargo test target names, and "frontend" if frontend tests changed' },
  left_visible: { type: 'string', description: 'what is still visible or possible after the change, and to whom' },
  not_done: { type: 'string' },
}, required: ['status', 'what_changed', 'files', 'targets_touched'] }
// A note for one task whose first attempt a usage limit cut off. Other tasks' prompts do not change, so their saved results are reused on a resume.
const RESUME_NOTES = {
  // '<task id>': `\n\nRESUME NOTE: an earlier attempt at this task was cut off ... (say where its saved draft is and that it is unreviewed)`,
}
const REPAIR_NOTES = {
}
const fixes = []
for (const id of IDS) {
  const done = fixes.filter(f => f.result && f.result.commit).map(f => `${f.id}: ${f.result.commit}`).join('; ') || 'none yet'
  const r = await agent(`${GROUND}

${WRITE_RULES}

Earlier tasks of this round already committed: ${done}.${RESUME_NOTES[id] || ''}

YOUR TASK is "${id}". Print it with:
${readTask(id)}

Check the task against the code first. If the code already does it, prove that with a test, commit the test and return status not-needed. If it cannot be done as written without breaking a rule above, or it needs something this sandbox does not have, return status blocked with the reason and commit nothing.
If an existing test asserts the old behaviour that the owner's decision changes (for example it expects "forbidden" where the decision now requires "not found"), change that expectation to the new rule, keep it asserting a refusal for the same callers, and say so in the commit message. That is following the decision, not weakening a test; removing or loosening an assertion to get green is weakening.
For a task with a screen change: build it in the existing screen, add the unit test the task names, run the frontend commands above, and say in your report that nobody has seen it in a real browser. For a docs or test-only task, edit only what the task names.`, { label: `fix8:${id}`, phase: 'Fix', schema: FIX_SCHEMA, ...optFor(`fix8:${id}`) })
  fixes.push({ id, result: r })
}
const built = fixes.filter(f => f.result && f.result.commit && f.result.status !== 'blocked')
log(`fixes: ${fixes.map(f => f.id + '=' + (f.result ? f.result.status : 'none')).join(', ')}`)

phase('Review')
const REVIEW_SCHEMA = { type: 'object', properties: {
  problems: { type: 'array', items: { type: 'object', properties: {
    id: { type: 'string' }, task_id: { type: 'string' },
    severity: { type: 'string', enum: ['blocker', 'should-fix', 'note'] },
    where: { type: 'string' }, problem: { type: 'string' }, fix: { type: 'string' } },
    required: ['id', 'task_id', 'severity', 'where', 'problem', 'fix'] } },
  verdict: { type: 'string' },
}, required: ['problems', 'verdict'] }
const reviewPrompt = f => `${GROUND}

READ-ONLY: do not edit any file and do not run cargo. You did not write this change.
Task "${f.id}" was built in commit ${f.result.commit}. Print the task with:
${readTask(f.id)}
Read the diff (git show ${f.result.commit}) and the code around it.
WHAT THE BUILDER REPORTED
${JSON.stringify(f.result)}

YOUR JOB: find what is wrong.
 1. Does the change do what the title says on every entry point (REST, Socket.IO, bot API, terminal client, background jobs, the desktop shell)? Name any route that still does the old thing.
 2. Does the new test fail without the change, for the right reason? Does it prove the title or less?
 3. Was any check or test weakened, any record WabiDB persists changed outside the versioned path, anything left switched off?
 4. For a setting: what happens when it was never saved, and when its file is unreadable or malformed? Who can change it, and does a rogue admin or a stolen session gain from that? What does an older client see?
 5. Does it lock out someone who must keep access (the owner above all, a member recovering an account, a call or upload in progress)?
 6. Does it do more, less or other than the owner's recorded decision for this question? Quote the record.
 7. Is every sentence about privacy in comments, messages, screen text and docs true? Are all locale files changed together?
Report only what you checked, with file:line. Use ids like "${f.id}#1" and task_id "${f.id}". "blocker" and "should-fix" need a concrete fix.`
const sweepPrompt = `${GROUND}

READ-ONLY: do not edit any file and do not run cargo.
This round changed the code between ${BASE} and HEAD (git log ${BASE}..HEAD, git diff ${BASE}..HEAD). Its tasks, by id in the order file: ${JSON.stringify(IDS)}.
YOUR JOB: an independent sweep that starts from the code, not from the task list. Look for: ${SWEEP}.
For each thing you find: who, by which route (file:line), what they can still see or do, and which recorded decision of the owner forbids it. Report as problems only what a recorded decision forbids and the code still allows, or a regression this round introduced (something that worked before and must keep working). Use task_id "sweep" and ids like "sweep#1". Put open questions for the owner in the verdict, each answerable in a few words.`
const reviews = await parallel([
  ...built.map(f => () => agent(reviewPrompt(f), { label: `review8:${f.id}`, phase: 'Review', schema: REVIEW_SCHEMA, ...optFor(`review8:${f.id}`) })),
  () => agent(sweepPrompt, { label: `review8:sweep-${ROUND}`, phase: 'Review', schema: REVIEW_SCHEMA, ...optFor(`review8:sweep-${ROUND}`) }),
])
const problems = reviews.filter(Boolean).flatMap(r => r.problems || [])
const serious = problems.filter(p => p.severity !== 'note')
log(`review: ${problems.length} problems reported, ${serious.length} not notes`)

phase('Verify')
const VERIFY_SCHEMA = { type: 'object', properties: {
  id: { type: 'string' }, verdict: { type: 'string', enum: ['confirmed', 'not-a-problem', 'owner-decision'] },
  evidence: { type: 'string' }, fix: { type: 'string' },
}, required: ['id', 'verdict', 'evidence'] }
const verdicts = (await parallel(serious.map(p => () => agent(`${GROUND}

READ-ONLY: do not edit any file and do not run cargo.
A reviewer reported the problem below about this round's changes (git log ${BASE}..HEAD). You are a second, independent reader. Check it in the code. Default to not-a-problem only if you can show the code does not do what is claimed; use owner-decision if fixing it would be a product choice the record does not settle.
THE REPORTED PROBLEM
${JSON.stringify(p)}`, { label: `rverify8:${p.id}`, phase: 'Verify', schema: VERIFY_SCHEMA, ...optFor(`rverify8:${p.id}`) }).then(v => v ? { ...p, second: v } : { ...p, second: null })))).filter(Boolean)
const confirmed = verdicts.filter(v => v.second && v.second.verdict === 'confirmed')
log(`verify: ${confirmed.length} confirmed of ${serious.length}`)

phase('Repair')
const repairs = []
const units = [...new Set(confirmed.map(c => c.task_id))]
for (const u of units) {
  const list = confirmed.filter(c => c.task_id === u)
  const r = await agent(`${GROUND}

${WRITE_RULES}

Independent reviewers reported the problems below about this round's changes (git log ${BASE}..HEAD), and a second reader confirmed each. Check each in the code yourself. Fix those that hold, each with a test that fails first; say why for any you reject. Stay inside what the owner decided. If fixing a point would need an existing test's expectation to follow the owner's decision, change it as described for the original tasks and say so.
CONFIRMED PROBLEMS FOR "${u}"
${JSON.stringify(list)}${REPAIR_NOTES[u] || ''}`, { label: `repair8:${u}`, phase: 'Repair', schema: FIX_SCHEMA, ...optFor(`repair8:${u}`) })
  repairs.push({ unit: u, problems: list.map(l => l.id), result: r })
}

phase('Prove')
const targets = [...new Set([...fixes, ...repairs].flatMap(f => (f.result && f.result.targets_touched) || []))]
const PROVE_SCHEMA = { type: 'object', properties: {
  repeat_runs: { type: 'array', items: { type: 'string' } },
  unstable: { type: 'array', items: { type: 'string' } },
  passed: { type: 'integer' }, failed: { type: 'integer' }, ignored: { type: 'integer' },
  failing_tests: { type: 'array', items: { type: 'string' } },
  not_on_sandbox_list: { type: 'array', items: { type: 'string' } },
  frontend: { type: 'string', description: 'result of the frontend unit tests, type check and translation check if frontend files changed, else "not touched"' },
  tree_clean: { type: 'boolean' },
  notes: { type: 'string' },
}, required: ['repeat_runs', 'unstable', 'passed', 'failed', 'ignored', 'failing_tests', 'not_on_sandbox_list', 'frontend', 'tree_clean'] }
const prove = await agent(`${GROUND}

You may run tests. Change no file. You are the only agent running cargo right now.
Test command prefix: ${TESTCMD} (read .agents/skills/wabi-run-tests/SKILL.md first).
YOUR JOB:
 1. Run each of these touched test targets in full three times and report any test whose result changes between runs: ${JSON.stringify(targets)}.
 2. Run the whole wabi-server suite once with --no-fail-fast, output to SCRATCH_DIR/after-${ROUND}-tests.log. Count the "test result" lines yourself. The last full run: ${LAST_RUN}; its failures were all on the sandbox-only list in the skill file. Report totals, every failing test, and separately any failure not on that list with its panic text; run such a test alone 5 more times and say how often it fails.
 3. If any file under frontend/ changed since ${BASE} (git diff --stat ${BASE}..HEAD -- frontend), run in frontend: bun test --isolate src/lib, bun run check, node scripts/check-i18n.mjs, and report each result.
 4. If any file under src-tauri/ changed since ${BASE}, say whether its tests could be built and run here, and their result.
 5. Confirm git status --short is empty.`, { label: `prove8:${ROUND}`, phase: 'Prove', schema: PROVE_SCHEMA, ...PROVE_OPT })

phase('Docs')
const DOCS_SCHEMA = { type: 'object', properties: {
  commit: { type: 'string' }, files: { type: 'array', items: { type: 'string' } },
  statements_changed: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' },
}, required: ['files', 'statements_changed'] }
const docs = await agent(`${GROUND}

YOUR JOB: bring the written record up to date, truthfully and in plain words. Edit documentation only; you are the only agent writing right now.
 - ${PLANDOC}: in "Answers to the numbered questions (owner, 2026-12-10)", say for each row this round touched what is now built on this branch (not merged, not deployed) and in which commits, and correct any row whose wording the results below show to be untrue. Add a short entry to "Progress" for build round ${ROUND}.
 - ${REPORT}: in the part that follows the round of 10 December, add or extend a section on building the owner's answers with a short subsection for build round ${ROUND}: what was decided, what was built with commits and tests, what was blocked or held and why, what review found and what was repaired, the test results, and what is still visible or possible and to whom. Update the "Decisions waiting for the owner" entries for the questions this round built so they no longer read as waiting, and add the new full run to the table of full runs.
 - Any other living document under docs/ (and the skills under .agents/skills) that describes behaviour this round changed: search for it and correct it. docs/PROJECT_STATUS.md when a maturity or behaviour statement there is now untrue. Operator-facing changes (a default that changed, a new setting, a command or port that changed) go into the operator document that covers them.
Keep the existing style. Claim nothing beyond the evidence below. Nobody has tried any of this in a real browser, on a phone or on a second device: say so where it matters. Then run python3 -m unittest discover -s scripts/tests (it must end OK), commit by explicit path with the two trailer lines below, and push.
Trailers:
(the attribution lines your own session gives you)

WHAT WAS BUILT (task ids are in the order file)
${JSON.stringify(fixes)}

REVIEW: REPORTED PROBLEMS WITH THE SECOND READER'S VERDICT
${JSON.stringify(verdicts)}

SWEEP AND REVIEW VERDICTS
${JSON.stringify(reviews.filter(Boolean).map(r => r.verdict))}

REPAIRS
${JSON.stringify(repairs)}

REPEAT RUNS AND FULL RUN
${JSON.stringify(prove)}`, { label: `docs8:${ROUND}`, phase: 'Docs', schema: DOCS_SCHEMA, ...optFor(`docs8:${ROUND}`) })

return { round: ROUND, fixes, problems, verdicts, review_verdicts: reviews.filter(Boolean).map(r => r.verdict), repairs, prove, docs }
