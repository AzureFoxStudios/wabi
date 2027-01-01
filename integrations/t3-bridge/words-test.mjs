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
	assert.deepEqual(writer.bring(), { may: ['here|a', 'here|b'], outcomes: [], mine: [] });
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
	answer = null; await it.writer.send(); assert.deepEqual(it.sent.map(({ message }) => message.split('\n\n')[1]), ['first', 'second']);
	it.writer.bring(); it.writer.took([]);
	answer = new Error('no line'); it.writer.took([order('n6')]); await it.writer.send();
	it.writer.jobs.get('n6').since = 0; await it.writer.send(); assert.equal(it.writer.bring().outcomes[0].stage, 'unsure');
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
		assert.deepEqual(await after('none'), { show: null, told: false }, 'nothing shown, nothing to write to');
	} finally { console.log = say; }
});
