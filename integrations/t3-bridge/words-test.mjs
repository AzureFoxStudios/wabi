import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { chooseShown, Reader, Shown } from '../../frontend/static/computer/chats.mjs';
import { head, Writer } from '../../frontend/static/computer/words.mjs';
class SignedOut extends Error {}
const refused = (text) => Object.assign(new Error(text), { refused: true });
const order = (number, text = 'Go on', key = 'here|a') => ({ number, key, by: 'ann', text });

/** A T3 Code with one chat in each of two projects, and a program that has them on its list. */
function setup({ into = 'all', show = 'all', send } = {}) {
	const sent = [], choice = { show, told: true, into }, projectOf = { a: 'p', b: 'q' };
	const t3 = { async tool(name, args) {
		if (name === 't3_thread_read') return { thread: { projectId: projectOf[args.threadId] }, items: sent.map(({ message }, n) => ({ position: n + 1, type: 'user_message', createdBy: 'agent', messageId: `m${n + 1}`, text: message })) };
		assert.equal(name, 't3_thread_send');
		await send?.(args);
		// The same number again is the same message.
		const same = sent.findIndex(({ clientRequestId }) => clientRequestId === args.clientRequestId);
		if (same < 0) sent.push(args);
		return { messageId: `m${(same < 0 ? sent.length - 1 : same) + 1}` };
	} };
	const shown = { read: () => ({ ...choice }) }, state = {}, parts = { shown, t3, log() {}, SignedOut };
	const make = () => {
		const reader = new Reader(parts), writer = new Writer({ ...parts, reader, state, save() {} });
		reader.show = show; reader.read = true;
		for (const id of ['a', 'b']) reader.rows.set(`here|${id}`, { thread: { threadId: id, projectId: projectOf[id] }, chat: {} });
		reader.wanted = { looking: false, open: [{ key: 'here|a', after: null, before: null, question: null, trouble: null }, { key: 'here|b', after: null, before: null, question: null, trouble: null }] };
		return { reader, writer };
	};
	return { ...make(), make, sent, choice, projectOf, state };
}

test('words go out once, marked and with their number, and Wabi hears of it', async () => {
	const { reader, writer, sent } = setup();
	assert.deepEqual(writer.bring(), { may: ['here|a', 'here|b'], answers: true, outcomes: [], mine: [] });
	writer.took([order('n1', '/compact')]); assert(writer.busy && !writer.due);
	await writer.send(); await writer.send();
	assert.deepEqual(sent.map(({ threadId, message, clientRequestId, mode }) => [threadId, message, clientRequestId, mode]), [['a', `${head('ann', 'n1')}/compact`, 'wabi-n1', 'auto']]);
	assert.match(sent[0].message, /^From Wabi: ann wrote this there\..*number n1\.\n\n\/compact$/s, 'never begins with the words themselves');
	assert(writer.due); assert.deepEqual(writer.bring().outcomes, [{ number: 'n1', stage: 'sent', why: null }]);
	// That call got lost: Wabi hands them out again, and they are not sent again.
	assert.equal(writer.bring().outcomes.length, 1);
	writer.took([]); assert(!writer.busy);
	// In the chat's own text they are the person's, without the line for the chat.
	reader.mine = [];
	const page = await reader.page({ key: 'here|a', after: null, before: null, question: null, trouble: null }, { threadId: 'a', projectId: 'p' }, 50_000, true);
	assert.deepEqual([page.messages[0].text, writer.bring().mine], ['/compact', [{ key: 'here|a', position: 1, number: 'n1' }]]);
});

test('a program that stopped halfway sends nothing twice', async () => {
	const all = setup();
	all.writer.took([order('n1')]); await all.writer.send();
	const { writer } = all.make(); // Started again. Wabi never heard what became of it.
	writer.took([order('n1')]); await writer.send();
	assert.equal(all.sent.length, 1); assert.equal(writer.bring().outcomes[0].stage, 'sent');
	// Stopped while it was going out, and then the choice was taken back: nobody knows.
	all.state.written = [{ number: 'n2', by: 'ann' }]; all.choice.into = null;
	writer.took([order('n2')]); await writer.send(); assert.equal(writer.bring().outcomes[0].stage, 'unsure');
	// Nobody has the page open, so the list was not read since the start. The words find their chat.
	all.choice.into = 'all'; const late = all.make(), { rows } = late.reader; late.reader.rows = new Map(); late.reader.read = false;
	late.reader.look = async () => { late.reader.rows = rows; late.reader.read = true; };
	late.writer.took([order('n3')]); await late.writer.send(); assert.equal(all.sent.length, 2);
});

test('a chat on a machine that hangs does not take the turn of another one', async () => {
	const it = setup({ send: ({ threadId }) => { if (threadId === 'a') throw new Error('no line'); } });
	it.reader.rows.set('far|a', it.reader.rows.get('here|a'));
	it.writer.took([order('n1', 'x', 'far|a'), order('n2', 'x', 'here|b')]); await it.writer.send();
	assert.deepEqual(it.writer.bring().outcomes.map(({ number, stage }) => [number, stage]), [['n2', 'sent']]);
	assert(it.writer.turns.get('far|a') && it.writer.busy);
});

test('what was left out on the computer stays out of reach, also when a chat moves or the choice changes', async () => {
	const some = setup({ into: [{ id: 'p' }] });
	assert.deepEqual(some.writer.bring().may, ['here|a']);
	some.writer.took([order('n1', 'x', 'here|b'), order('n2', 'x', 'here|unknown')]); await some.writer.send();
	some.projectOf.a = 'q'; some.writer.took([order('n3')]); await some.writer.send();
	assert.deepEqual(some.writer.bring().outcomes.map(({ stage, why }) => [stage, why]), [['refused', 'not_allowed'], ['refused', 'not_allowed'], ['refused', 'not_allowed']]);
	const hidden = setup({ into: 'all', show: [{ id: 'q' }] }); assert.deepEqual(hidden.writer.bring().may, ['here|b'], 'not shown is not written to either');
	const never = setup(); never.choice.into = undefined; assert.deepEqual(never.writer.bring().may, [], 'chosen before there was writing');
	const late = setup(); late.writer.took([order('n1')]); late.choice.into = null; await late.writer.send();
	assert.deepEqual([...some.sent, ...late.sent], []);
});

test('a T3 Code that says no is told in a word; one that is silent keeps the order of the words', async () => {
	let answer = refused('Thread runs above this caller');
	const it = setup({ send: () => { if (answer) throw answer; } });
	const outcome = async (number) => { it.writer.took([order(number)]); await it.writer.send(); const [{ stage, why }] = it.writer.bring().outcomes; it.writer.took([]); return [stage, why]; };
	assert.deepEqual(await outcome('n1'), ['refused', 'rights']);
	answer = refused('The thread has an open question'); assert.deepEqual(await outcome('n2'), ['refused', 'asks']);
	answer = refused('Full up'); assert.deepEqual(await outcome('n3'), ['refused', 'Full up']);
	answer = new Error('no line'); it.writer.took([order('n4', 'first'), order('n5', 'second')]); await it.writer.send();
	assert(!it.writer.due); assert(!it.writer.jobs.get('n5').tried, 'the second waits for the first');
	answer = null; await it.writer.send(); assert.equal(it.sent.length, 0, 'the machine rests'); it.writer.rests.clear();
	await it.writer.send(); assert.deepEqual(it.sent.map(({ message }) => message.split('\n\n')[1]), ['first', 'second']);
	it.writer.bring(); it.writer.took([]);
	answer = new Error('no line'); it.writer.took([order('n6')]); await it.writer.send();
	// T3 Code took it the first time, and only the answer got lost: a refusal now does not mean that it never arrived.
	it.writer.rests.clear(); answer = refused('Thread runs above this caller'); await it.writer.send(); assert.equal(it.writer.bring().outcomes[0].stage, 'unsure'); it.writer.took([]);
	answer = null; it.writer.took([order('n8')]); it.writer.jobs.get('n8').until = 0; const before = it.sent.length; await it.writer.send();
	assert.deepEqual([it.writer.bring().outcomes[0].why, it.sent.length], ['late', before], 'the computer slept: not sent hours later'); it.writer.took([]);
	// Fetched shortly before Wabi gives it up, and the line broke: not five more minutes from then on.
	it.writer.took([{ ...order('n9'), age: 840 }]); assert(it.writer.jobs.get('n9').until <= Date.now() + 60_000); await it.writer.send(); it.writer.bring(); it.writer.took([]);
	answer = new SignedOut('over'); it.writer.took([order('n7')]); await assert.rejects(it.writer.send(), SignedOut);
});

test('writing is a choice of its own on the computer, and off unless it is made', async () => {
	const shown = new Shown(join(mkdtempSync(join(tmpdir(), 'wabi-t3-')), 'shown.json'));
	const t3 = { async tool(name) { if (name === 't3_project_list') return { projects: [{ id: 'p', title: 'Garden' }, { id: 'q', title: 'Secret' }] }; throw new Error('Unknown tool'); } };
	const say = console.log; console.log = () => {};
	try {
		const after = async (...answers) => { await chooseShown(shown, t3, SignedOut, async () => answers.shift() ?? ''); return shown.read(); };
		assert.deepEqual(await after('', ''), { show: 'all', told: false });
		assert.deepEqual(await after('', '1'), { show: 'all', told: false, into: [{ id: 'p', title: 'Garden' }] });
		shown.write('all', true); assert.deepEqual(shown.read().into, [{ id: 'p', title: 'Garden' }], 'hearing from Wabi changes no choice');
		assert.deepEqual(await after('1', '2'), { show: [{ id: 'p', title: 'Garden' }], told: false }, 'what is not shown cannot be written to');
		assert.deepEqual(await after('none'), { show: null, told: false }, 'nothing shown, nothing to write to');
	} finally { console.log = say; }
});

test('a linked machine that lost its answer has not refused, and the same number is tried again', async () => {
	let answer = refused('The linked environment did not answer');
	const it = setup({ send: () => { if (answer) throw answer; } });
	it.reader.rows.set('far|a', { thread: { threadId: 'a', projectId: 'p', env: 'far' }, chat: {} });
	it.writer.took([order('n1', 'x', 'far|a')]); await it.writer.send(); assert(!it.writer.due);
	answer = refused('No answer. The call may still have run.'); it.writer.took([order('n2')]); await it.writer.send(); assert(!it.writer.due, 'here too');
	answer = null; it.writer.rests.clear(); await it.writer.send();
	assert.deepEqual(it.writer.bring().outcomes.map(({ stage }) => stage), ['sent', 'sent']);
	answer = refused('Thread runs above this caller'); it.writer.took([order('n3', 'x', 'far|a')]); await it.writer.send();
	assert.deepEqual(it.writer.bring().outcomes.map(({ stage, why }) => [stage, why]), [['refused', 'rights']]);
});

test('words that are in the chat before the answer of T3 Code came are the person\'s all the same, once', async () => {
	const it = setup(), { reader, writer, sent } = it;
	writer.took([order('n1')]); await writer.send();
	it.state.written = [{ number: 'n1', by: 'ann', key: 'here|a' }]; reader.mine = [];
	const read = () => reader.page({ key: 'here|a', after: null, before: null, question: null, trouble: null }, { threadId: 'a', projectId: 'p' }, 50_000, true);
	assert.equal((await read()).messages[0].text, 'Go on'); assert.deepEqual(reader.mine, [{ key: 'here|a', position: 1, number: 'n1' }]);
	writer.took([]); writer.took([order('n1')]); await writer.send(); assert.deepEqual([sent.length, writer.bring().outcomes[0].stage], [1, 'sent']);
	// The same line in another chat is only somebody's copy.
	it.state.written = [{ number: 'n1', by: 'ann', key: 'here|b' }]; reader.mine = []; await read(); assert.deepEqual(reader.mine, []);
});

test('a question is answered once, with a mark on every answer', async () => {
	const one = { id: 'Which ones?', question: 'Which ones?', options: [{ label: 'Beans', description: 'Beans' }, { label: 'Peas', description: 'Green ones' }], multiSelect: true }, free = { id: 'f', question: 'When?', options: [], required: false };
	let questions = [one, free], ids = ['q'], fails = null, onList = () => {}, project = 'p'; const given = [], items = [], choice = { show: 'all', into: 'all', told: true };
	const t3 = { async tool(name, args) {
		if (name === 't3_thread_read') return { thread: { projectId: project, pendingRequestCount: ids.length }, items, hasMore: false };
		assert.equal(name, 't3_pending_request');
		if (args.action === 'list') { onList(); return { requestIds: ids }; }
		if (args.action === 'read') return { questions };
		given.push(args.answers); items.push({ position: items.length + 2, type: 'user_message', createdBy: 'agent', messageId: `async-answer:${args.requestId}`, text: Object.entries(args.answers).map(([id, text]) => `${id}\n${text}`).join('\n\n') }); if (fails) throw fails; ids = []; return {};
	} };
	const shown = { read: () => ({ ...choice }) }, state = {}, parts = { shown, t3, log() {}, SignedOut };
	const reader = new Reader(parts), writer = new Writer({ ...parts, reader, state, save() {} }), open = { key: 'here|a', after: 1, before: null, question: null, trouble: null };
	Object.assign(reader, { show: 'all', read: true }); reader.rows.set('here|a', { thread: { threadId: 'a', projectId: 'p' }, chat: {} });
	const look = () => reader.page(open, { threadId: 'a', projectId: 'p' }, 50_000, true), forms = (form) => { reader.wanted = { looking: false, open: [{ ...open, form }] }; return writer.bring().forms; };
	await look();
	assert.equal(forms(undefined), undefined, 'an older Wabi'); assert.equal(forms('q'), undefined, 'Wabi has it');
	const first = forms(null); assert(reader.grew > 200, 'counted'); assert.equal(forms(null), undefined, 'not twice, Wabi names it one call later'); assert(forms(null), 'it got lost');
	assert.deepEqual(first, [{ key: 'here|a', id: 'q', questions: [
		{ id: 'Which ones?', text: 'Which ones?', options: [{ label: 'Beans', about: '' }, { label: 'Peas', about: 'Green ones' }], several: true, least: 1, must: true },
		{ id: 'f', text: 'When?', options: [], several: false, least: 1, must: false } ] }]);
	const answer = async (number, answers, form = 'q') => { writer.took([{ ...order(number, 'words'), answer: { form, answers } }]); await writer.send(); const [outcome] = writer.bring().outcomes; writer.took([]); return [outcome?.stage, outcome?.why]; };
	assert.deepEqual(await answer('n1', { 'Which ones?': ['Beans'] }, 'old'), ['refused', 'gone']);
	assert.deepEqual(await answer('n2', { f: ['soon'] }), ['refused', 'gone'], 'one is missing');
	assert.deepEqual(await answer('n3', { 'Which ones?': ['Beans'], f: ['42'] }), ['refused', 'bare']);
	questions = [{ ...one, allowCustomAnswer: false }]; assert.deepEqual(await answer('n4', { 'Which ones?': ['Beans'] }), ['refused', 'only_t3']);
	questions = [{ ...one, header: 'Resume session' }]; assert.deepEqual(await answer('n4b', { 'Which ones?': ['Beans'] }), ['refused', 'only_t3']);
	await look(); forms('q'); assert.equal(forms(null), undefined, 'no room for the mark');
	for (const doubled of [[one, { ...one, question: 'And now?' }], [{ ...one, options: [...one.options, { label: 'Beans', description: 'Other ones' }] }]]) { questions = doubled; await look(); forms('q'); assert.equal(forms(null), undefined, 'nobody could say which one is meant'); }
	questions = [one, free]; onList = () => { choice.into = null; }; assert.deepEqual(await answer('n4c', { 'Which ones?': ['Beans'] }), ['refused', 'not_allowed'], 'taken back just now'); onList = () => {}; choice.into = 'all';
	onList = () => { project = 'secret'; }; choice.into = choice.show = [{ id: 'p' }]; assert.deepEqual(await answer('n4d', { 'Which ones?': ['Beans'] }), ['refused', 'not_allowed'], 'the chat moved just now');
	project = 'p'; assert.equal(await look(), null, 'and its question stays there'); assert.equal(reader.forms.size, 0);
	project = 'p'; await reader.page({ ...open, question: 'Which ones?\n1. Beans\n2. Peas\n\nWhen?', form: null }, { threadId: 'a', projectId: 'p' }, 50_000, true); assert.equal(reader.forms.size, 0, 'nor its options, when Wabi has the words'); onList = () => {}; project = 'p'; choice.into = choice.show = 'all';
	questions = [one, free]; assert.equal(given.length, 0);
	assert.deepEqual(await answer('n5', { 'Which ones?': ['Beans', 'Peas'] }), ['sent', null]);
	assert.deepEqual([given.length, Object.keys(given[0])], [1, ['Which ones?']]);
	assert.match(given[0]['Which ones?'], /^Beans, Peas \(answered in Wabi by ann, not in T3 Code\..*number n5\)$/);
	// T3 Code makes a message of it: the person's, without the mark.
	reader.mine = []; assert.equal((await look()).messages[0].text, 'Which ones?\nBeans, Peas'); assert.equal(reader.mine[0].number, 'n5');
	// Handed out once more, because Wabi did not hear of it.
	assert.deepEqual(await answer('n5', { 'Which ones?': ['Beans', 'Peas'] }), ['sent', null]); assert.equal(given.length, 1);
	// No word came back, but the message is there.
	ids = ['s']; fails = new Error('No answer in time'); assert.deepEqual(await answer('n7', { 'Which ones?': ['Peas'] }, 's'), [undefined, undefined]);
	await look(); writer.rests.clear(); assert.deepEqual(await answer('n7', { 'Which ones?': ['Peas'] }, 's'), ['sent', null]); writer.jobs.clear();
	// No word came back, and then the question is gone: nobody knows whose answer that was.
	ids = ['r']; fails = new Error('No answer in time'); assert.deepEqual(await answer('n6', { 'Which ones?': ['Peas'] }, 'r'), [undefined, undefined]);
	ids = []; writer.rests.clear(); writer.took([{ ...order('n6'), answer: { form: 'r', answers: {} } }]); await writer.send();
	assert.equal(writer.bring().outcomes[0].stage, 'unsure'); assert.equal(writer.bring().answers, true);
	await look(); assert.equal(reader.forms.size, 0);
});
