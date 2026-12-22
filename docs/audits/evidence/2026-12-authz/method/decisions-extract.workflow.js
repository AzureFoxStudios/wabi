export const meta = {
  name: 'handover-document-extract',
  description: 'Read-only: pull every decision, every built stage, every idea and every owner-only check out of the working plan document, part by part, with a second reader correcting each part',
  phases: [
    { title: 'Extract', detail: 'one reader per part of the plan document' },
    { title: 'Verify', detail: 'a second reader corrects each part against the same lines' },
  ],
}
const DOC = 'docs/plans/2026-12-08-authorization-adjudication.md'
const PARTS = (args && args.parts) || []
const TOPICS = ['rank-and-staff', 'admins-switch', 'guests', 'accounts-and-sign-in', 'moderation', 'voice-and-calls', 'livekit', 'call-relay', 'dms-and-groups', 'owner-reach-into-private-chats', 'content-and-files', 'lore-and-projects', 'bots-and-ais', 'public-pages', 'hosting-backups-restore', 'setup-scripts', 'operator-door', 'private-access-and-tunnel', 'onboarding-and-dashboard', 'cloudflare', 'audit-method-and-rules', 'other']
const DECISION = {
  type: 'object',
  properties: {
    label: { type: 'string', description: 'The question label or short name exactly as the file uses it: "13", "N5", "K2", "W1", "Rank rule", "admins switch". One label per entry.' },
    topic: { type: 'string', enum: TOPICS },
    date: { type: 'string', description: 'Date of the decision as the file gives it, e.g. 2026-12-10.' },
    question: { type: 'string', description: 'The question in plain words, at most 30 words.' },
    owner_words: { type: 'string', description: 'The owner\'s own words for this, copied exactly, typos included, at most 350 characters. Empty if the file gives none.' },
    decision: { type: 'string', description: 'What was decided, in plain words a beginner can follow, at most 70 words. For an open question: what is in place today.' },
    decided_by: { type: 'string', enum: ['owner', 'owner-left-it-to-the-agent', 'agent-choice-open-to-correction', 'open-question'] },
    recommended: { type: 'string', description: 'For an open question: the recommended answer and the alternative, at most 50 words. Else empty.' },
    status_in_text: { type: 'string', enum: ['built', 'partly-built', 'queued', 'planned-not-queued', 'held', 'nothing-to-build', 'idea-only', 'open-question', 'unclear'] },
    status_detail: { type: 'string', description: 'What the file says is built (commits, build round), queued, held or left, at most 45 words.' },
    task_ids: { type: 'array', items: { type: 'string' }, description: 'Every build task id the file names for this decision, exactly; or a prefix ending in a hyphen such as "f2-" when the file names a family.' },
    changes_earlier: { type: 'string', description: 'If the file says this replaces or corrects an earlier answer or reading, say which and how. Else empty.' },
    lines: { type: 'string', description: 'Where in the file, e.g. "L212" or "L724-L729".' },
  },
  required: ['label', 'topic', 'question', 'owner_words', 'decision', 'decided_by', 'status_in_text', 'status_detail', 'task_ids', 'lines'],
}
const PROGRESS = { type: 'object', properties: { stage: { type: 'string' }, date: { type: 'string' }, summary: { type: 'string', description: 'What was done, at most 60 words.' }, commits: { type: 'string' }, tests: { type: 'string', description: 'Test totals as the file gives them, with what failed.' }, left_open: { type: 'string', description: 'What was not done or not checked, at most 50 words.' }, lines: { type: 'string' } }, required: ['stage', 'summary', 'lines'] }
const IDEA = { type: 'object', properties: { idea: { type: 'string' }, owner_words: { type: 'string' }, topic: { type: 'string', enum: TOPICS }, lines: { type: 'string' } }, required: ['idea', 'lines'] }
const CHECK = { type: 'object', properties: { check: { type: 'string', description: 'What only the owner can check, on what device or set-up, at most 40 words.' }, why: { type: 'string' }, lines: { type: 'string' } }, required: ['check', 'lines'] }
const OUT = {
  type: 'object',
  properties: {
    decisions: { type: 'array', items: DECISION },
    progress: { type: 'array', items: PROGRESS },
    ideas: { type: 'array', items: IDEA },
    owner_checks: { type: 'array', items: CHECK },
    notes: { type: 'string' },
  },
  required: ['decisions', 'progress', 'ideas', 'owner_checks'],
}
const VOUT = { type: 'object', properties: { ...OUT.properties, changes: { type: 'array', items: { type: 'string' }, description: 'Each correction you made: what was missing, wrong or not the owner\'s words.' } }, required: ['decisions', 'progress', 'ideas', 'owner_checks', 'changes'] }
const RULES = p => `
You are working in the repository at /home/user/wabi. THIS IS A READ-ONLY TASK: do not edit, create, move or delete any file; do not run cargo, bun, tests or builds; do not run any git command that writes. Another agent is building in this checkout.
The owner of this project decides its product rules and is a beginner. The work is being paused, and the owner asked for one document that says everything that is meant to be done, every decision, and where each stands. You supply the raw material from ONE PART of the working record.
YOUR PART: lines ${p.from} to ${p.to} of ${DOC} (${p.about}). Read them with: sed -n '${p.from},${p.to}p' ${DOC} . The lines are very long, so read the part in three or four pieces (for example 30 lines at a time) and read every line to its end. Do not read code. Read other lines of the same file only to understand a reference; do not extract from them.
What to return:
- decisions: EVERY decision, rule, answer, reading, agent's choice and open question in your lines, one entry each. A table row with a question label is one entry. A list of numbered rules (such as the rank rule's points) is one entry per rule. Include what the owner left to the agent, choices the agent took where the owner's words left room, and questions that are still open (with what is in place today and the recommended answer). Do not skip small ones.
- progress: every statement of what a stage or build round did: what was built, what review found, the test totals, and what was left open or not checked.
- ideas: things the file records as ideas that are NOT planned or built (for example an approvals system, a group leader, a stop-all-calls button).
- owner_checks: every check the file says only the owner can do, on a real device or a real set-up.
Rules for your output:
- Quote the owner exactly: copy the characters, typos included, and only words the file itself marks as the owner's (in quotation marks). Never put words in the owner's mouth. Where the file gives no owner words, leave owner_words empty.
- Keep the file's own distinction between what the owner decided, what the owner left to the agent, and what the agent chose.
- Where the file says a later reply changed an earlier reading, say so in changes_earlier.
- Use the file's labels exactly ("13", "N5", "K2"). Give every task id the file names for a decision.
- Plain words a beginner can follow, short sentences. No model names. Never write a private network address in full; say "a private address".
- Stay inside your lines. Say in "notes" anything you could not make sense of.
`
const res = await pipeline(PARTS,
  p => agent(`${RULES(p)}\nReturn the four lists.`, { label: `extract:${p.key}`, phase: 'Extract', schema: OUT }),
  (ex, p) => ex && agent(`${RULES(p)}\nYOUR JOB IS THE SECOND READ. Another reader already extracted this part; their lists are below. Read the same lines yourself, to the end of every line, and correct the lists: add every decision, built stage, idea or owner-only check they missed; fix any owner quote that is not exact or is not the owner's own words; fix a "decision" that says more or less than the file; fix decided_by, status and task ids; remove entries that are not in these lines. Return the COMPLETE corrected lists (not only the changes) and, in "changes", one line per correction.\n\nTHE FIRST READER'S LISTS:\n${JSON.stringify(ex)}`, { label: `verify:${p.key}`, phase: 'Verify', schema: VOUT }).then(v => ({ key: p.key, from: p.from, to: p.to, first: ex, final: v || ex, verified: !!v })))
log(`parts: ${(res || []).filter(Boolean).map(r => `${r.key} ${r.final.decisions.length} decisions${r.verified ? '' : ' (not verified)'}`).join(', ')}`)
return { parts: res }
