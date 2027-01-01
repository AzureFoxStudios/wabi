import { beforeEach, expect, mock, test } from 'bun:test';

const there: Record<string, unknown> = {}, USED = 'used';
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'token', getStoredDbUserId: () => 7, onAuthSessionCleared: () => () => {} }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://home.example' }));
mock.module('$lib/api/channelAccess', () => ({
	fetchChannel: async (_channel: string, url: string, { method = 'GET' } = {}) => {
		const path = url.split('/room/')[1].split('?')[0], answer = there[method === 'GET' ? path : `${method} ${path}`];
		if (answer === USED) return Response.json({ error: 'This operationId was used for something else' }, { status: 409 });
		return answer ? Response.json(answer) : new Response('{}', { status: 503 });
	}
}));
const { onlyMine, sameSent, sentOnto, thereAs, whatArrived, wouldDouble } = await import('./projectArrivals');
const { fillIn } = await import('./projectRules');
const { saveDecision } = await import('./projectWorkflow');
const { ArrivedBefore } = await import('./projectRefusal');

const number = 'ab0f0000-0000-4000-8000-000000000001', id = 'ab0f0000000040008000000000000001';
beforeEach(() => { for (const key of Object.keys(there)) delete there[key]; });

test('a card under this number, with these words', async () => {
	const fields = { title: 'Buy milk', status: 'todo' } as never;
	there.tasks = { tasks: [{ taskId: `task_${id}`, title: 'Buy milk', status: 'todo', revision: 1 }] };
	expect(await whatArrived('room', { what: 'card', fields }, number)).toMatchObject({ title: 'Buy milk' });
	expect(await whatArrived('room', { what: 'card', fields: { title: 'Buy bread', status: 'todo' } as never, unsure: true }, number)).toBeNull();
	// Nobody has touched it and it says something else: another window used this number.
	expect(await whatArrived('room', { what: 'card', fields: { title: 'Buy bread', status: 'todo' } as never }, number)).toBeNull();
	// Nothing else went out under this number. Somebody has moved the card since.
	there.tasks = { tasks: [{ taskId: `task_${id}`, title: 'Buy milk', status: 'done', revision: 2 }] };
	expect(await whatArrived('room', { what: 'card', fields }, number)).toMatchObject({ status: 'done' });
	expect(await thereAs('room', { what: 'card', fields }, crypto.randomUUID())).toBeNull();
	expect(await whatArrived('room', { what: 'card', fields }, crypto.randomUUID())).toBeNull();
});
test('a change is this person\'s, and the next revision', async () => {
	const sent = { what: 'card-change', id: 'c', revision: 3, fields: { title: 'Oak' } as never } as const;
	const card = (revision: number, by: number) => { there.tasks = { tasks: [{ taskId: 'c', title: 'Oak', revision, updatedByUserId: by }] }; };
	card(4, 7); expect(await whatArrived('room', sent, number)).not.toBeNull();
	card(4, 8); expect(await whatArrived('room', sent, number)).toBeNull();
	card(3, 7); expect(await whatArrived('room', sent, number)).toBeNull();
});
test('a suggestion is not what somebody saved as agreed', async () => {
	const words = { question: 'Colour?', answer: 'Green', reason: '', source: '', approve: true };
	const row = { ...words, decisionId: `decision_${id}`, replacedByDecisionId: null };
	there.decisions = { decisions: [{ ...row, state: 'suggested' }] };
	expect(await whatArrived('room', { what: 'decision', words, unsure: true }, number)).toBeNull();
	expect(await whatArrived('room', { what: 'decision', words: { ...words, approve: false } }, number)).not.toBeNull();
	there.decisions = { decisions: [{ ...row, state: 'approved' }] };
	expect(await whatArrived('room', { what: 'decision', words }, number)).not.toBeNull();
});
test('answers to a form: their card was made, unless nobody can say which answers made it', async () => {
	there.automations = { automations: [{ ruleId: 'r', runs: [{ cause: `form:${id}`, outcome: 'made' }] }] };
	expect(await whatArrived('room', { what: 'answers', id: 'r', revision: 1, answers: ['a'] }, number)).not.toBeNull();
	expect(await whatArrived('room', { what: 'answers', id: 'r', revision: 1, answers: ['a'], unsure: true }, number)).toBeNull();
	// As long as nobody has touched the card, it says which ones.
	const trigger = { kind: 'form', questions: [{ label: 'What?' }, { label: 'Who?' }, { label: 'When?' }] };
	there.automations = { automations: [{ ruleId: 'r', revision: 1, trigger, card: { description: 'About {title}:' }, runs: [{ cause: `form:${id}`, outcome: 'made', taskId: 't' }] }] };
	there.tasks = { tasks: [{ taskId: 't', revision: 1, description: 'About The tap:\n\n**What?**\nThe tap', notes: '**When?**\nToday' }] };
	expect(await whatArrived('room', { what: 'answers', id: 'r', revision: 1, answers: ['The tap ', '', 'Today'], unsure: true }, number)).not.toBeNull();
	// Somebody has changed the form since: then the card can't be compared with it.
	expect(await whatArrived('room', { what: 'answers', id: 'r', revision: 2, answers: ['The sink', '', ''] }, number)).not.toBeNull();
	expect(await whatArrived('room', { what: 'answers', id: 'r', revision: 2, answers: ['The tap', '', 'Today'], unsure: true }, number)).toBeNull();
	for (const answers of [['The sink', '', 'Today'], ['tap', '', 'Today'], ['Thetap', '', 'Today'], ['The tap', 'Today', ''], ['', '', 'Today']]) expect(await whatArrived('room', { what: 'answers', id: 'r', revision: 1, answers }, number)).toBeNull();
	there.automations = { automations: [{ ruleId: 'r', runs: [{ cause: `form:${id}`, outcome: 'too_many' }] }] };
	expect(await whatArrived('room', { what: 'answers', id: 'r', revision: 1, answers: ['a'] }, number)).toBeNull();
});
test('without an answer nobody knows', async () => {
	await expect(whatArrived('room', { what: 'card', fields: { title: 'x' } as never }, number)).rejects.toBeDefined();
	expect(wouldDouble({ what: 'round', id: 'r', revision: 1, round: 1, work: {} as never })).toBe(true);
	expect(wouldDouble({ what: 'state', state: 'working', note: '' })).toBe(false);
});
test('a comment is not the approval that is pressed after it', () => {
	const said = { what: 'verdict', id: 'r', round: 1, before: 0, verdict: 'comment', note: 'Looks good' } as const;
	expect(sameSent(said, { ...said, before: 3, unsure: true })).toBe(true);
	expect(sameSent(said, { ...said, verdict: 'approve' })).toBe(false);
	expect(sameSent(said, { ...said, note: 'Looks very good' })).toBe(false);
	// It goes onto what the comment left. A newer one is left as it is.
	const mine = { userId: 7, byAi: false }, approve = { ...said, verdict: 'approve' } as const;
	expect(sentOnto(approve, { revision: 2, round: 1, verdicts: [mine] })).toMatchObject({ before: 1, verdict: 'approve' });
	expect(sentOnto({ ...said, before: 2 }, { revision: 2, round: 1, verdicts: [mine] })).toBeNull();
	// A new round, or what somebody else said: that has to be seen first.
	expect(sentOnto(approve, { revision: 3, round: 2, verdicts: [mine] })).toBeNull();
	expect(sentOnto(approve, { revision: 3, round: 1, verdicts: [mine, { userId: 8, byAi: false }] })).toBeNull();
	expect(sentOnto(approve, { revision: 3, round: 1, verdicts: [mine, { userId: 7, byAi: true }] })).toBeNull();
	const round = { what: 'round', id: 'r', revision: 1, round: 1, work: {} as never } as const;
	expect(sentOnto(round, { revision: 4, round: 2 })).toMatchObject({ revision: 4, round: 2 });
	expect(sentOnto(round, { revision: 1, round: 1 })).toBeNull();
	expect(onlyMine(round, { revision: 2 })).toBe(true);
	expect(onlyMine(round, { revision: 3 })).toBe(false);
});
test('the same address of an upload, signed or not', () => {
	const said = (note: string) => ({ what: 'verdict', id: 'r', round: 1, before: 0, verdict: 'comment', note }) as const;
	expect(sameSent(said('See /uploads/a.png?lk=1&le=2&ls=3'), said('See /uploads/a.png'))).toBe(true);
});
test('who says they are at work', async () => {
	const sent = { what: 'state', state: 'working', note: 'Tiles' } as const;
	there.workroom = { people: [{ userId: 7, byAi: true, state: 'working', note: 'Tiles', taskId: null }, { userId: 7, byAi: false, state: 'working', note: 'Tiles', taskId: null }] };
	expect(await whatArrived('room', sent, number)).toMatchObject({ byAi: false });
	expect(await whatArrived('room', { ...sent, note: 'Floor' }, number)).toBeNull();
});
test('corrected answers are not taken for saved when nobody can compare them any more', async () => {
	const rule = { ruleId: 'r', revision: 1, runs: [{ cause: `form:${id}`, outcome: 'made', taskId: 't' }] } as never;
	there.automations = { automations: [rule] };
	there['POST automations/r/form'] = rule;
	there.tasks = { tasks: [{ taskId: 't', revision: 1 }] };
	expect(await fillIn('room', rule, number, ['a'], true)).toMatchObject({ ruleId: 'r' });
	there.tasks = { tasks: [{ taskId: 't', revision: 2 }] };
	await expect(fillIn('room', rule, number, ['a'], true)).rejects.toBeInstanceOf(ArrivedBefore);
	expect(await fillIn('room', rule, number, ['a'])).toMatchObject({ ruleId: 'r' });
});
test('a suggestion over an agreed decision is made once, also when its answer got lost', async () => {
	const words = { question: 'Colour?', answer: 'Green', reason: '', source: '' };
	const agreed = { ...words, answer: 'Blue', decisionId: `decision_${id}`, state: 'approved', suggestedByUserId: 7, decidedByUserId: 7, replacesDecisionId: null, replacedByDecisionId: null };
	const mine = { ...words, decisionId: 'decision_2', state: 'suggested', suggestedByUserId: 7, replacesDecisionId: agreed.decisionId, replacedByDecisionId: null };
	there.decisions = { decisions: [agreed, mine] };
	there['POST decisions'] = USED;
	expect(await saveDecision('room', { ...words, operationId: number, approve: false })).toMatchObject({ decisionId: 'decision_2' });
});
