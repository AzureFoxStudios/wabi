export const meta = {
  name: 'notes-8c5-8c6-sort-verify-plan',
  description: 'Read-only: sort the small notes that the reviewers and builders of build rounds 8c5 and 8c6 left, have a second reader try to refute each real one, plan tasks for the confirmed ones, and have an independent reader check each plan',
  phases: [
    { title: 'Sort', detail: 'one reader per group of notes, against the code at HEAD' },
    { title: 'Verify', detail: 'a second reader tries to refute every note sorted as real or as an owner question' },
    { title: 'Plan', detail: 'task records and plain owner questions for what was confirmed' },
    { title: 'Check', detail: 'an independent reader tries to break each plan' },
  ],
}

const A = args || {}
const NOW = A.now || '2026-12-12'
const SP = 'SCRATCH_DIR'
const RES = '/home/user/wabi/docs/audits/evidence/2026-12-authz/results'
const PLANDOC = '/home/user/wabi/docs/plans/2026-12-08-authorization-adjudication.md'
// Steps in args.keep_labels finished earlier under the model named in args.keep_model and keep that option so a resume reuses them; every other step inherits the session's model.
const KEEP_DONE = new Set((args && args.keep_labels) || [])
const KEEP_MODEL = (args && args.keep_model) || ''
const optFor = label => (KEEP_DONE.has(label) && KEEP_MODEL) ? { model: KEEP_MODEL } : {}

const RULES = `You work in /home/user/wabi on branch claude/bold-pasteur-gfch5s (HEAD was ${A.base} at ${NOW}; other agents commit while you work, so read files as they are and never rely on a line number you did not just read).

THIS IS A READ-ONLY TASK. Hard rules:
- Do not edit, create or delete any file inside /home/user/wabi. Do not commit, stash, checkout, reset or push. Do not run cargo, bun or the test suites: another agent is building and testing right now, and two builds at once break each other.
- That other agent is editing scripts/setup-forWindows.ps1, its tests, core/addons/tailcat and core/crates/wabi-server/src/api/tailcat.rs. Read them if you must, but they may change under you.
- If you need to try something, copy what you need into your own new folder under ${SP}/notes-8c56/<your label>/ and run it there. Small shell or Python runs are fine. A real coturn 4.6.1 is at /usr/bin/turnserver and PowerShell 7 at ${SP}/pwsh/pwsh; stop any process you start, by its process id, and stop nothing you did not start.
- Never print a secret value (a key, a token, a relay address that may hold a login and a password) in your answer.
- Follow AGENTS.md. In particular: privacy wording must stay truthful (rules 13 and 14), no persisted WabiDB record may change outside the versioned path (rule 5), and nothing may be called tried or proven that was only read.
- The owner's decisions are in ${PLANDOC} (sections "Owner decisions" and "Answers to the numbered questions"). Open owner questions are labelled there (N1 to N8, O1 to O3, E1, E2, H, A, R, T, V and others). You must not decide one. The owner's standing rule: the owner must never be locked out of their own server by a safety feature.
- Write for a reader who is new to the code: plain words, short sentences, say what a person can do or what breaks.`

const HOW_TO_READ = `HOW TO READ THE NOTES. The reviewers' and builders' reports are in two committed files:
- ${RES}/round8-reviews.json : keys "<run>/review8:<task>" hold {verdict, problems:[{id, severity, where, problem, fix, ...}]}; keys "<run>/rverify8:<task>#<n>" are problems a second reader already judged (confirmed ones were repaired; skip those problems).
- ${RES}/fix-results.json : keys "<run>/fix8:<task>" and "<run>/repair8:<task>" hold the builder's report; its fields left_visible and not_done are notes too.
The runs are wf_3a19bb17-55f (build round 8c5) and wf_e94af232-030 (build round 8c6). Print what you need with a short python3 -c that loads the JSON and prints the keys below in full; do not guess their content.`

const GROUPS = [
  { key: 'door', title: 'the emergency commands door (build round 8c5)',
    keys: 'run wf_3a19bb17-55f: review8: and fix8:/repair8: for q44-bad-port-value-refuses-and-refusal-names-no-port, r2-door-weak-secret-warns-loudly, r2-door-never-throttles-the-operator, r2-door-refusals-say-what-happened, r2-door-timeout-ignores-http-timeout-setting, r2-docs-operator-door-secret-and-no-throttle, and review8:sweep-8c5 with repair8:sweep',
    lens: 'Who can turn the real operator away, learn something about the door from outside, or read the secret (a log, a reply, a process list, a docs example a real install would copy).' },
  { key: 'restore-relay-address-media', title: 'the restore guide, the relay address before sign-in, and guest media rooms (build round 8c5)',
    keys: 'run wf_3a19bb17-55f: review8: and fix8:/repair8: for r8c3-docs-restore-step-builds-and-fits-podman, q14b-runtime-turn-address-signed-in, q14b-docs-relay-address-sign-in, q16b-pin-guest-media-room-follows-channel-access',
    lens: 'Whether an operator following the guide word for word ends in a working, signed-out-everyone restore; whether anyone not signed in, a bot, or a no-longer-admitted account still gets the relay address; whether a guest gets a media room or a helper address for a channel they cannot open.' },
  { key: 'relay', title: 'the call relay: deny list, its own address, docs (build round 8c6)',
    keys: 'run wf_e94af232-030: review8: and fix8:/repair8: for f3c-relay-test-names-every-deny-line, f3c-relay-ipv6-forms-of-denied-ranges, f3c-relay-allowed-peer-ipv6-forms-stay-refused, f3c-relay-docs-ipv6-forms-and-log-check, f3d-relay-test-model-maps-own-public-address, f3d-relay-entrypoint-allows-own-container-address, f3d-relay-docs-relay-to-relay-after-repair, and problems sweep#1, sweep#4, sweep#5 and sweep#6 of review8:sweep-8c6',
    lens: 'What someone holding a relay password (any member, a guest where guests are on, a stolen sign-in) can reach through the relay that they should not; any public address wrongly refused; any way coturn fails to start; any sentence in the docs or the record that says a call "works" when only a rendering test checked it. Files: turn-server/turnserver.conf.template, turn-server/docker-entrypoint.sh, docker-compose.yml, docs/deployment/TURN_SETUP.md, core/crates/wabi-server/tests/turn_configuration_contract.rs.' },
  { key: 'launch-and-tests', title: 'scripts/launch.sh, and the test that timed out (build round 8c6)',
    keys: 'run wf_e94af232-030: review8: and fix8:/repair8: for f3c-launch-relay-refusal-hides-the-address, f3c-launch-read-relay-lines-like-compose, f3c-launch-relay-checks-before-it-writes, f3c-launch-outside-relay-secret-wording, f3c-launch-relay-uri-cases-shared-with-server, f3c-launch-docs-relay-reading-and-deploy-clean, test-breakout-close-socket-timeout-under-load, and problems sweep#2 and sweep#3 of review8:sweep-8c6',
    lens: `Three things matter most here. (1) sweep#3 says a first run of scripts/launch.sh with no wabi.config and no WABI_MODE stops with "Invalid WABI_MODE: normal", so the script stops a fresh install the server would start. Nobody has checked this. Reproduce it or refute it: copy scripts/launch.sh and whatever it sources into your scratch folder, put stand-in docker/podman/bun commands that only print on PATH, and run the first-run path; also read what docs/deployment/SELF-HOST-GUIDE.md, INSTALL.md and the README tell a new operator to do before running it. (2) sweep#2 says a real TURN_HMAC_KEY on an earlier line is overwritten without a copy when a later line is empty. Reproduce or refute in scratch. (3) The builder of the test task measured that creating breakout rooms makes about fourteen durable writes one after another while holding the server-wide membership write gate (core/crates/wabi-server/src/socketio/breakout_ops.rs and the gate in AppState), up to about 3 seconds under disk load. Read who may send create-breakout-rooms, how often, how many rooms and members one request may name, and what else waits on that gate (joins, leaves, bans, kicks, role changes?). Say plainly whether an ordinary member, a guest or a bot can use it to stall everyone's membership changes, and what bounds it. Do not run the server. Also: the builder says other test targets keep their own copy of a socket helper with a 3 second limit per poll; list them (grep tests/ for "socket transport timed out").` },
]

const SORT_SCHEMA = { type: 'object', required: ['items', 'not_read', 'plain_summary'], properties: {
  items: { type: 'array', items: { type: 'object', required: ['note_id', 'source_key', 'summary', 'class', 'evidence', 'why'], properties: {
    note_id: { type: 'string', description: 'group key, a dash and a number, e.g. relay-3' },
    source_key: { type: 'string', description: 'the JSON key and problem id or field it came from' },
    summary: { type: 'string' },
    class: { type: 'string', enum: ['already-fixed', 'covered-by-queued-task', 'not-a-problem', 'backlog', 'real', 'owner-question'] },
    covered_by: { type: 'string', description: 'for covered-by-queued-task: the task id in round8-build-order.json; for already-fixed: the commit' },
    who_is_affected: { type: 'string' },
    evidence: { type: 'string', description: 'file and line you read at HEAD, or the scratch run and its output' },
    why: { type: 'string' },
  } } },
  not_read: { type: 'array', items: { type: 'string' }, description: 'any key you were asked to read and could not' },
  plain_summary: { type: 'string' },
} }
const VERIFY_SCHEMA = { type: 'object', required: ['verdicts', 'plain_summary'], properties: {
  verdicts: { type: 'array', items: { type: 'object', required: ['note_id', 'verdict', 'evidence', 'severity', 'kind', 'what_to_do'], properties: {
    note_id: { type: 'string' },
    verdict: { type: 'string', enum: ['confirmed', 'not-a-problem', 'unsure'] },
    evidence: { type: 'string' },
    severity: { type: 'string', enum: ['high', 'medium', 'low', 'nit'] },
    kind: { type: 'string', enum: ['fix-task', 'docs-task', 'test-task', 'owner-question', 'backlog', 'nothing'] },
    what_to_do: { type: 'string' },
    tried: { type: 'string', description: 'what you ran in scratch, or "read only"' },
  } } },
  plain_summary: { type: 'string' },
} }
const TASK = { type: 'object', required: ['id', 'title', 'kind', 'today', 'change', 'files', 'failing_test', 'stored_data_change', 'needs_ui', 'sandbox_provable', 'size', 'risks', 'owner_hands', 'depends_on', 'conflicts_with', 'from_notes'], properties: {
  id: { type: 'string', description: 'short kebab-case, starting with n8c- ' }, title: { type: 'string' },
  kind: { type: 'string', enum: ['refusal', 'behaviour', 'config', 'docs', 'test', 'setting-server'] },
  today: { type: 'string' }, change: { type: 'string' }, files: { type: 'array', items: { type: 'string' } },
  failing_test: { type: 'string', description: 'the test that fails before the change and passes after, and how it shows it still bites' },
  stored_data_change: { type: 'boolean' }, needs_ui: { type: 'boolean' }, sandbox_provable: { type: 'boolean' },
  size: { type: 'string', enum: ['small', 'medium', 'large'] },
  risks: { type: 'array', items: { type: 'string' } }, owner_hands: { type: 'string' },
  depends_on: { type: 'array', items: { type: 'string' } }, conflicts_with: { type: 'array', items: { type: 'string' } },
  from_notes: { type: 'array', items: { type: 'string' } },
  hold_for_owner: { type: 'string', description: 'empty, or the owner question this task waits for' },
} }
const PLAN_SCHEMA = { type: 'object', required: ['tasks', 'owner_questions', 'backlog', 'plain_summary'], properties: {
  tasks: { type: 'array', items: TASK },
  owner_questions: { type: 'array', items: { type: 'object', required: ['question', 'today', 'recommended', 'other_answers', 'why_it_is_the_owners'], properties: {
    question: { type: 'string' }, today: { type: 'string' }, recommended: { type: 'string' },
    other_answers: { type: 'array', items: { type: 'string' } }, why_it_is_the_owners: { type: 'string' },
    holds_tasks: { type: 'array', items: { type: 'string' } }, already_asked_as: { type: 'string', description: 'an existing label such as O1 or E2 if this is the same question, else empty' },
  } } },
  backlog: { type: 'array', items: { type: 'object', required: ['note_id', 'line'], properties: { note_id: { type: 'string' }, line: { type: 'string' } } } },
  plain_summary: { type: 'string' },
} }
const CHECK_SCHEMA = { type: 'object', required: ['verdict', 'findings', 'per_task', 'notes'], properties: {
  verdict: { type: 'string', enum: ['ready', 'needs-changes', 'unsound'] },
  findings: { type: 'array', items: { type: 'object', required: ['task_id', 'severity', 'what', 'exact_fix'], properties: {
    task_id: { type: 'string' }, severity: { type: 'string', enum: ['high', 'medium', 'low', 'nit'] }, what: { type: 'string' },
    exact_fix: { type: 'string', description: 'the exact words to add, remove or replace in which field' },
  } } },
  per_task: { type: 'array', items: { type: 'object', required: ['id', 'ready', 'why'], properties: {
    id: { type: 'string' }, ready: { type: 'string', enum: ['build', 'build-after-fixes', 'hold-for-owner', 'drop'] }, why: { type: 'string' } } } },
  owner_questions_ok: { type: 'string' },
  notes: { type: 'string' },
} }

const results = await pipeline(
  GROUPS,
  g => agent(`${RULES}

${HOW_TO_READ}

YOUR GROUP: ${g.title}.
Read these keys in full: ${g.keys}.

Every problem a reviewer wrote that has no rverify8 entry, and every separate point in a builder's left_visible or not_done, is one note. For each note decide, by reading the code and docs as they are at HEAD (and by a scratch run where the note can be tried without a build):
- already-fixed: a later commit settled it (name the commit);
- covered-by-queued-task: a task in ${RES}/round8-build-order.json (rounds or held) already does it (name the task id; print that file's tasks with python, do not guess);
- not-a-problem: the note is wrong, or describes something the owner decided or the record already states plainly;
- backlog: true but small, with no one harmed and nothing untrue left in the docs;
- real: someone can do something they should not, a script or the server stops or loses something for an honest operator, a test proves less than its name says in a way that could hide a regression in a permission check, or a doc or record states something untrue;
- owner-question: only the owner can choose (say which existing label it is, if any).
Be strict about "real": give the file and line or the scratch output. Lens for this group: ${g.lens}

Return every note, not only the real ones.`, { label: `sort:${g.key}`, phase: 'Sort', schema: SORT_SCHEMA, ...optFor(`sort:${g.key}`) }),

  (sorted, g) => {
    const todo = (sorted.items || []).filter(i => i.class === 'real' || i.class === 'owner-question')
    if (!todo.length) return { sorted, verified: { verdicts: [], plain_summary: 'nothing was sorted as real or as an owner question' } }
    return agent(`${RULES}

${HOW_TO_READ}

You are the SECOND READER for: ${g.title}. A first reader sorted this group's notes and called the ones below real, or a question for the owner. You did not see their reasoning beyond what is here, and your job is to try to REFUTE each one: read the code at HEAD yourself, try it in scratch where it can be tried without a build, and look for the guard, test or doc sentence the first reader missed. If you cannot decide, say unsure and say what would decide it. A missing verdict counts as unverified, so return one for every note.

For each confirmed note say how bad it is (high: a permission can be bypassed, a secret is shown, an honest install is stopped or loses data; medium: a real fault with a narrow path; low; nit) and what kind of work it needs.

THE NOTES:
${JSON.stringify(todo)}`, { label: `verify:${g.key}`, phase: 'Verify', schema: VERIFY_SCHEMA, ...optFor(`verify:${g.key}`) })
      .then(v => ({ sorted, verified: v }))
  },

  (sv, g) => {
    const conf = (sv.verified.verdicts || []).filter(v => v.verdict === 'confirmed' && v.kind !== 'nothing')
    if (!conf.length) return { ...sv, plan: { tasks: [], owner_questions: [], backlog: [], plain_summary: 'nothing confirmed needs a task' } }
    const byId = Object.fromEntries((sv.sorted.items || []).map(i => [i.note_id, i]))
    return agent(`${RULES}

You are the PLANNER for: ${g.title}. A second reader confirmed the notes below. Turn them into the smallest set of build tasks, each one small enough for one agent to build with a test that fails first. Merge notes that one change settles. Put true-but-small ones in backlog as one line each.

Rules for a task record:
- Work from the code at HEAD; quote the text you would change, not only line numbers.
- "today" says what happens now and who is affected, in plain words. "change" says exactly what to do, step by step, and what must not change.
- "failing_test" names the test file, what it asserts, why it fails before the change, and how the builder shows it still bites (for example a scratch edit that is never committed).
- A set-up script must never stop an operator whose install the server itself would start, never leave .env in a state the server refuses, never delete or change a line the operator wrote without keeping a copy and saying so, and never print a secret. A relay line must never silently stop calls that work today and must never stop coturn from starting.
- Never weaken a permission check or a test. No persisted WabiDB record changes. Nothing deploys or touches the owner's live server.
- If the right behaviour is a product choice, write an owner question in plain words with a recommended answer (a) and the other answers, and either plan the cautious default now or mark the task hold_for_owner. Use an existing label in already_asked_as when the question is already in the record (for example O1, O2, O3, E1, E2, N5).
- Check ${RES}/round8-build-order.json for queued or held tasks that touch the same files, and name them in conflicts_with with the order to build in.
- Say in owner_hands what only the owner can check on a real machine, or "None.".

THE CONFIRMED NOTES, with the first reader's entry for each:
${JSON.stringify(conf.map(v => ({ ...v, first_reader: byId[v.note_id] || null })))}`, { label: `plan:${g.key}`, phase: 'Plan', schema: PLAN_SCHEMA, ...optFor(`plan:${g.key}`) })
      .then(p => ({ ...sv, plan: p }))
  },

  (svp, g) => {
    if (!(svp.plan.tasks || []).length && !(svp.plan.owner_questions || []).length) return { ...svp, check: { verdict: 'ready', findings: [], per_task: [], notes: 'no tasks or questions to check' } }
    return agent(`${RULES}

You are an INDEPENDENT READER trying to break a plan for: ${g.title}. You did not write it. For each task below, read the code at HEAD and ask:
- Is "today" true? Is the change the smallest one that settles it, and does it do exactly what it says and nothing more?
- Could building it stop an honest operator's install, lose a line or a key they wrote, print a secret, lock the owner out, refuse a call that works today, stop coturn from starting, weaken a permission check or a test, or change a persisted record?
- Would the failing test really fail before the change and pass after, and does it still bite?
- Does it decide an open owner question (N1 to N8, O1 to O3, E1, E2 or any other in ${PLANDOC}) without the owner? Is each owner question put truthfully and plainly, with the cautious side as the default?
- Does it collide with a queued or held task in ${RES}/round8-build-order.json that it does not name?
Try what can be tried in scratch without a build. Give each finding as an exact fix to a named field, so that a program could apply it. Say for each task whether it can be built as written, after your fixes, must wait for the owner, or should be dropped.

THE PLAN:
${JSON.stringify(svp.plan)}

WHAT THE SECOND READER CONFIRMED:
${JSON.stringify((svp.verified.verdicts || []).filter(v => v.verdict === 'confirmed'))}`, { label: `check:${g.key}`, phase: 'Check', schema: CHECK_SCHEMA, ...optFor(`check:${g.key}`) })
      .then(c => ({ ...svp, check: c }))
  },
)

return results.map((r, i) => r ? { group: GROUPS[i].key, ...r } : { group: GROUPS[i].key, failed: true })
