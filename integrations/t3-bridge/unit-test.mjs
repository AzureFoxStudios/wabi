import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const box = mkdtempSync(join(tmpdir(), 'wabi-t3-'));
process.env.WABI_T3_STATE = join(box, 's.json'); process.env.T3CODE_HOME = box;
const { Bridge, split } = await import('../../frontend/static/computer/wabi-t3.mjs');
const { Shown } = await import('../../frontend/static/computer/chats.mjs');
const choice = new Shown(join(box, 'shown.json')); choice.write('all');
const refused = (text) => Object.assign(new Error(text), { refused: true });
const door = (tools) => ({ calls: [], async tool(name, args) { this.calls.push([name, args]); return tools[name](args); } });
const base = () => ({ project: { id: 'p', title: 'P' }, started: true, seen: ['old'] });

test('long answers are cut into three at most, without broken characters', () => {
	assert.deepEqual(split('  hi '), ['hi']);
	assert.deepEqual(split(''), []);
	const parts = split('😀'.repeat(9000));
	assert.equal(parts.length, 3);
	for (const part of parts) { assert(part.length <= 4000); assert(part.isWellFormed()); }
	assert(parts[2].endsWith('in T3 Code.'));
});
test('a message that did arrive is not sent twice', async () => {
	const chat = [{ messageId: 'old', fromYou: false, text: 'x' }]; let broken = true;
	const wabi = door({ read_my_private_chat: () => ({ items: chat }), message_my_person: ({ text }) => { chat.unshift({ messageId: 'm' + chat.length, fromYou: true, text }); if (broken) { broken = false; throw new Error('connection lost'); } return {}; } });
	const bridge = new Bridge(base(), wabi, door({})); bridge.say('answer');
	await assert.rejects(bridge.deliver()); await bridge.deliver();
	assert.equal(chat.filter((m) => m.text === 'answer').length, 1); assert.equal(bridge.state.outbox.length, 0);
});
test('a full hour keeps the message until the person writes', async () => {
	let full = true; const sent = [];
	const wabi = door({ read_my_private_chat: () => ({ items: full ? [] : [{ messageId: 'n', fromYou: false, text: '!help' }] }), message_my_person: ({ text }) => { if (full) throw refused('several messages'); sent.push(text); }, sync_computer: () => ({ requests: [] }) });
	const bridge = new Bridge(base(), wabi, door({})); bridge.say('late');
	await bridge.round(); assert.equal(bridge.state.outbox.length, 1);
	full = false; await bridge.round(); assert.equal(sent[0], 'late'); assert.equal(sent.length, 2);
});
test('a long message is read whole; order is kept; nothing is carried out twice', async () => {
	const items = [{ messageId: 'b', fromYou: false, text: 'second' }, { messageId: 'a', fromYou: false, text: 'first ', nextTextOffset: 6 }, { messageId: 'old', fromYou: false, text: 'x' }];
	const wabi = door({ read_my_private_chat: ({ textOffset }) => textOffset ? { items: [{ messageId: 'a', text: 'half', nextTextOffset: null }] } : { items }, message_my_person: () => ({}) });
	const t3 = door({ t3_thread_launch: () => ({ threadId: 't', runId: 'r' }), t3_pending_request: () => ({ requestIds: [] }), t3_thread_read: () => ({ items: [{ position: 4 }] }), t3_thread_send: () => ({ runId: 'r' }) });
	const bridge = new Bridge(base(), wabi, t3); await bridge.listen(); await bridge.listen();
	const launch = t3.calls.filter(([name]) => name === 't3_thread_launch');
	assert.equal(launch.length, 1); assert.equal(launch[0][1].message, 'first half'); assert.equal(launch[0][1].runtimeMode, 'approval-required');
	assert.deepEqual(t3.calls.filter(([name]) => name === 't3_thread_send').map(([, args]) => args.message), ['second']);
});
test('a text that begins like a command goes on as words, so that T3 Code can mark where it came from', async () => {
	const t3 = door({ t3_pending_request: () => ({ requestIds: [] }), t3_thread_read: () => ({ items: [] }), t3_thread_send: () => ({ runId: 'r' }) });
	const bridge = new Bridge({ ...base(), thread: 't' }, door({}), t3);
	await bridge.take('/clear'); await bridge.take('$5 is fine'); await bridge.take('costs $5');
	assert.deepEqual(t3.calls.filter(([name]) => name === 't3_thread_send').map(([, args]) => args.message), ['From Wabi:\n\n/clear', 'From Wabi:\n\n$5 is fine', 'costs $5']);
});
test('a question is shown once and a number answers it', async () => {
	const said = []; const t3 = door({ t3_thread_wait: () => ({ status: 'running', timedOut: true }), t3_thread_read: () => ({ thread: { pendingRequestCount: 1 }, items: [] }), t3_pending_request: ({ action }) => action === 'list' ? { requestIds: ['q'] } : action === 'read' ? { questions: [{ id: 'one', question: 'Which?', options: [{ label: 'Peas' }, { label: 'Beans' }] }] } : {} });
	const bridge = new Bridge({ ...base(), thread: 't', run: 'r' }, door({}), t3); bridge.say = (text) => said.push(text);
	await bridge.follow(); await bridge.follow(); assert.deepEqual(said, ['Which?\n1. Peas\n2. Beans']);
	await bridge.take('2'); assert.deepEqual(t3.calls.at(-1)[1].answers, { one: 'Beans (answered in Wabi, not in T3 Code)' });
});
test('what is left is reported before any AI may give orders, and an order is then refused', async () => {
	mkdirSync(join(box, 'caches'), { recursive: true });
	writeFileSync(join(box, 'caches', 'claudeAgent.json'), JSON.stringify({ usageLimits: { checkedAt: new Date().toISOString(), windows: [{ id: 'seven_day', windowDurationMins: 10080, usedPercent: 30 }] } }));
	const reports = [], order = { requestId: '12345678-a', askedBy: 'rosie', askedById: 7, kind: 'send', sessionId: 's', instructions: 'x', origin: { roomId: 'r', threadId: 't', postId: 'p', postText: 'x' } };
	const wabi = door({ read_my_private_chat: () => ({ items: [] }), sync_computer: ({ report }) => { reports.push(structuredClone(report)); return { requests: reports.length === 1 ? [order] : [] }; }, post_in_thread: () => ({}) });
	const t3 = door({ orchestrator_capabilities: () => ({ providers: [] }), t3_project_list: () => ({ projects: [{ id: 'p', title: 'P', workspaceRoot: box }] }), t3_thread_list: () => ({ threads: [] }) });
	const bridge = new Bridge(base(), wabi, t3);
	await bridge.round(); await bridge.round();
	assert.equal(reports[0].limits[0].windows[0].usedPercent, 30);
	assert.deepEqual([reports[0].projects, reports[0].sessions], [[], []], 'no project is told before it is approved');
	assert.equal(reports[1].updates[0].stage, 'refused');
	assert(!t3.calls.some(([name]) => name === 't3_thread_send'));
});
test('the effort of the private chat is shown, changed for this thread and used for new ones', async () => {
	const said = [];
	let selection = { instanceId: 'claudeAgent', model: 'opus', options: [{ id: 'ultracode', value: false }] };
	const t3 = door({
		orchestrator_capabilities: () => ({ providers: [{ providerInstanceId: 'claudeAgent', models: [{ id: 'opus', options: [{ id: 'effort', values: ['low', 'medium', 'high', 'max'], default: 'medium' }] }] }] }),
		t3_thread_configure: ({ modelSelection }) => { if (modelSelection) selection = modelSelection; return { modelSelection: selection }; },
		t3_thread_read: () => ({ thread: { title: 'Beans', status: 'idle', model: 'opus', threadId: 't', link: '[Beans](t3-thread://v2/env-1/t)' }, items: [] }),
		t3_thread_launch: () => ({ threadId: 't2', runId: 'r' }), t3_pending_request: () => ({ requestIds: [] }),
	});
	const bridge = new Bridge({ ...base(), model: { instanceId: 'claudeAgent', model: 'opus' }, thread: 't' }, door({}), t3); bridge.say = (text) => said.push(text);
	await bridge.take('!effort'); assert.match(said.at(-1), /Effort is medium.*low, medium, high, max/, 'the usual one of the model');
	await bridge.take('!effort enormous'); assert.match(said.at(-1), /Effort is medium/); assert.equal(bridge.state.effort, undefined);
	await bridge.take('!effort High'); assert.deepEqual(selection.options, { ultracode: false, effort: 'high' });
	await bridge.take('!status'); assert.match(said.at(-1), /Effort: high/); assert.match(said.at(-1), /https:\/\/app\.t3\.codes\/threads\/env-1\/t/);
	await bridge.take('!new'); await bridge.take('!status'); assert.match(said.at(-1), /No thread yet[\s\S]*Effort: high/);
	await bridge.take('Plant peas');
	assert.deepEqual(t3.calls.find(([name]) => name === 't3_thread_launch')[1].modelSelection, { instanceId: 'claudeAgent', model: 'opus', options: { effort: 'high' } });
	assert.equal(said.at(-1), 'New thread: https://app.t3.codes/threads/env-1/t2', 'the person can find the work again');
});
test('a T3 Code that does not tell about effort stops neither the status nor a new thread', async () => {
	const said = [], no = () => { throw refused('not for you'); };
	const t3 = door({ orchestrator_capabilities: no, t3_thread_configure: no, t3_thread_read: () => ({ thread: { title: 'Beans', status: 'idle', model: 'opus', threadId: 't', link: '[Beans](t3-thread://v2/env-1/t)' }, items: [] }), t3_thread_launch: () => ({ threadId: 't2', runId: 'r' }), t3_pending_request: () => ({ requestIds: [] }) });
	const model = { instanceId: 'claudeAgent', model: 'opus' };
	const bridge = new Bridge({ ...base(), model, effort: 'high', thread: 't' }, door({}), t3); bridge.say = (text) => said.push(text);
	await bridge.take('!status'); assert.match(said.at(-1), /Now: idle/); assert(!said.at(-1).includes('Effort'));
	await bridge.take('!new Plant peas');
	assert.deepEqual(t3.calls.find(([name]) => name === 't3_thread_launch')[1].modelSelection, model);
});

const said = (bridge) => { const all = []; bridge.say = (text) => all.push(text); return all; };
test('several questions are asked one after another and answered together', async () => {
	const questions = [{ id: 'a', question: 'Which?', options: [{ label: 'Peas' }, { label: 'Beans' }] }, { id: 'c', question: 'Where?', options: [{ label: 'Pot' }, { label: 'Bed' }, { label: 'Roof' }], multiSelect: true }, { id: 'd', question: 'When?' }];
	let pending = ['q'], fail = true;
	const t3 = door({ t3_thread_wait: () => ({ status: 'running', timedOut: true }), t3_thread_read: () => ({ thread: { pendingRequestCount: pending.length }, items: [] }), t3_pending_request: ({ action }) => { if (action === 'list') return { requestIds: pending }; if (action === 'read') return { questions }; if (fail) { fail = false; throw refused('not now'); } pending = []; return {}; } });
	const bridge = new Bridge({ ...base(), thread: 't', run: 'r' }, door({}), t3), all = said(bridge);
	const sent = () => t3.calls.filter(([, args]) => args.action === 'respond');
	await bridge.follow(); assert.deepEqual(all, ['Question 1 of 3\nWhich?\n1. Peas\n2. Beans']);
	await bridge.take('2'); assert.match(all.at(-1), /^Question 2 of 3\nWhere\?[\s\S]*several/);
	await bridge.follow(); assert.equal(all.length, 2, 'nothing is asked twice');
	await bridge.take('1, 9'); assert.match(all.at(-1), /not one of the numbers/); all.pop();
	await bridge.take('1, 3'); assert.equal(all.at(-1), 'Question 3 of 3\nWhen?'); assert.equal(sent().length, 0);
	await assert.rejects(bridge.take('Monday')); await bridge.take('Tuesday');
	assert.deepEqual(sent().at(-1)[1].answers, { a: 'Beans (answered in Wabi, not in T3 Code)', c: 'Pot, Roof (answered in Wabi, not in T3 Code)', d: 'Tuesday (answered in Wabi, not in T3 Code)' }); assert.equal(bridge.state.form, null);
});
test('an answer that may belong into a field for a number is left to T3 Code', async () => {
	const t3 = door({ t3_pending_request: ({ action }) => action === 'list' ? { requestIds: ['q'] } : action === 'read' ? { questions: [{ id: 'a', question: 'How many?', options: [] }] } : {} });
	const bridge = new Bridge({ ...base(), thread: 't', run: 'r', asked: 'q' }, door({}), t3), all = said(bridge);
	const sent = () => t3.calls.filter(([, args]) => args.action === 'respond');
	for (const text of ['42', '-1.5', '2027-01-02', '2027-01-02 14:00', '1 000', '1e5', 'true', 'ann@example.org', 'https://example.org/a']) { await bridge.take(text); assert.match(all.at(-1), /answer in T3 Code/, text); }
	assert.equal(sent().length, 0);
	await bridge.take('42 pots'); assert.equal(sent()[0][1].answers.a, '42 pots (answered in Wabi, not in T3 Code)');
});
test('a message written before the question was seen is not taken as its answer; answers to a question that is gone are not sent on', async () => {
	let pending = ['q'];
	const t3 = door({ t3_pending_request: ({ action }) => action === 'list' ? { requestIds: pending } : { questions: [{ id: 'a', question: 'Delete it?' }, { id: 'b', question: 'Sure?' }] } });
	const bridge = new Bridge({ ...base(), thread: 't', run: 'r' }, door({}), t3), all = said(bridge);
	await bridge.take('yes, also water the peas'); assert.match(all[0], /did not pass that on[\s\S]*Delete it\?/); assert(!bridge.state.form);
	await bridge.take('no'); pending = []; await bridge.take('yes'); assert.match(all.at(-1), /were not sent/);
	assert(t3.calls.every(([name, args]) => name === 't3_pending_request' && args.action !== 'respond'));
});
const row = (threadId, more = {}) => ({ threadId, title: threadId, status: 'completed', updatedAt: '2026-12-30T10:00:00Z', settledAt: null, snoozedUntil: null, parentThreadId: null, ...more });
test('all chats are listed, those that wait for the person first', async () => {
	const pages = [[row('old', { parentThreadId: 'busy', relationshipToParent: 'fork', updatedAt: '2026-12-01T10:00:00Z' }), row('busy', { status: 'running' }), row('away', { settledAt: '2026-12-29T10:00:00Z' }), row('child', { parentThreadId: 'busy', relationshipToParent: 'subagent' }), row('later', { snoozedUntil: '2027-01-01T00:00:00Z' })], [row('background', { status: 'waiting', updatedAt: '2026-12-02T10:00:00Z' }), row('asks', { status: 'running', waitingForInput: true, updatedAt: '2026-11-01T10:00:00Z' }), row('new'), row('moved', { movedTo: {} })]];
	const t3 = door({ t3_thread_list: ({ cursor }) => ({ threads: pages[cursor], nextCursor: cursor ? null : 1 }), t3_environment_links: () => { throw new Error("T3 Code: Tool 't3_environment_links' not found"); } });
	const bridge = new Bridge({ ...base(), thread: 'new' }, door({}), t3), all = said(bridge);
	await bridge.take('!open 1'); assert.match(all.at(-1), /!chats first/);
	await bridge.take('!chats'); assert.deepEqual(bridge.state.list.map((chat) => chat.id), ['asks', 'busy', 'background', 'new', 'old']);
	assert.match(all.at(-1), /^1 waits for you\.[\s\S]*1\. asks · waits for you\n2\. busy · working\n3\. background · waits for something in the background\n4\. new · finished · your own chat with me\n5\. old/);
	await bridge.take('!open 9'); assert.match(all.at(-1), /1 to 5/);
	pages.splice(0, 2, [], []); await bridge.take('!chats beans'); assert.match(all.at(-1), /No chat has “beans”/); assert.equal(t3.calls.findLast(([name]) => name === 't3_thread_list')[1].titleContains, 'beans');
});
test('another chat is read and never written to', async () => {
	const items = [{ position: 1, type: 'user_message', createdBy: 'user', text: 'Plant beans' }, { position: 2, type: 'assistant_message', text: 'Old words' }, { position: 3, type: 'assistant_message', text: 'Which beans?' }];
	const t3 = door({ t3_thread_wait: () => ({ status: 'completed' }), t3_pending_request: ({ action }) => action === 'list' ? { requestIds: ['q'] } : { questions: [{ id: 'a', question: 'Red?', options: [{ label: 'Yes' }] }] },
		t3_thread_read: ({ threadId, afterPosition }) => afterPosition === undefined ? { thread: { title: 'Garden', status: 'running', pendingRequestCount: 1, link: `[Garden](t3-thread://v2/env-1/${threadId})` }, items } : { items: [{ type: 'assistant_message', runId: 'r', text: 'Own work is done' }] } });
	const bridge = new Bridge({ ...base(), thread: 'mine', run: 'r', after: 0, list: [{ id: 'x', title: 'X' }, { id: 'garden', title: 'Garden' }] }, door({}), t3), all = said(bridge);
	await bridge.take('!open 2');
	assert.equal(all.at(-1), '[Garden](https://app.t3.codes/threads/env-1/garden)\nReading only · waits for you\n\nIt asks:\nRed?\n1. Yes\nPlease answer in T3 Code.\n\nYou wrote last:\nPlant beans\n\nIts newest words:\nWhich beans?');
	const before = t3.calls.length;
	for (const text of ['1', 'Yes please', '!stop', '!new water them']) { await bridge.take(text); assert.match(all.at(-1), /reading “Garden”[\s\S]*sent nothing/); }
	assert.equal(t3.calls.length, before, 'T3 Code hears nothing of it');
	await bridge.follow(); assert.match(all.at(-1), /^From your own chat with me[\s\S]*Own work is done$/);
	await bridge.take('!open'); assert.match(all.at(-1), /^\[Garden\]/);
	await bridge.take('!back'); assert.equal(bridge.state.look, null);
	assert(t3.calls.every(([name, args]) => ['t3_thread_wait', 't3_thread_read'].includes(name) || (name === 't3_pending_request' && args.action !== 'respond')));
});
test('a project that was left out is out of reach: in the list, for reading, and when it was open already', async () => {
	const t3 = door({ t3_environment_links: () => ({ links: [{ environmentId: 'z', label: 'Zephyr', status: 'expired' }] }), t3_thread_list: () => ({ threads: [row('beans', { projectId: 'garden' }), row('letter', { projectId: 'private' }), row('mine', { projectId: 'private' })] }),
		t3_thread_read: ({ threadId }) => ({ thread: { title: threadId, projectId: threadId === 'moved' ? 'private' : 'garden', status: 'completed', link: '' }, items: [{ position: 1, type: 'assistant_message', text: `Words of ${threadId}` }] }) });
	const bridge = new Bridge({ ...base(), thread: 'mine' }, door({}), t3), all = said(bridge);
	try {
		choice.write([{ id: 'garden', title: 'Garden' }]);
		await bridge.take('!chats'); assert.deepEqual(bridge.state.list.map((chat) => chat.id), ['beans', 'mine']); assert.doesNotMatch(all.at(-1), /letter|Zephyr/);
		await bridge.take('!open 1'); assert.match(all.at(-1), /Words of beans/);
		bridge.state.list = [{ id: 'letter', title: 'Letter', project: 'private' }, { id: 'moved', title: 'Moved', project: 'garden' }, { id: 'older', title: 'From an older list' }];
		t3.calls.length = 0;
		for (const number of [1, 3]) { await bridge.take(`!open ${number}`); assert.match(all.at(-1), /not shown in Wabi/); }
		assert.equal(t3.calls.length, 0, 'not even read');
		await bridge.take('!open 2'); assert.match(all.at(-1), /not shown in Wabi/); assert.doesNotMatch(all.join(), /Words of moved/); assert.equal(bridge.state.look, null);
		for (const text of ['Water them', '!model', '!effort high', '!status']) {
			t3.calls.length = 0; bridge.state.look = { id: 'letter', title: 'Letter', project: 'private' };
			await bridge.take(text); assert.match(all.at(-1), /not shown in Wabi any more[\s\S]*sent nothing/); assert.equal(t3.calls.length, 0); assert.doesNotMatch(all.at(-1), /Letter/);
		}
		// Moved while it is open: T3 Code is asked, and nothing is changed.
		for (const text of ['!model haiku', '!effort high', '!status']) {
			t3.calls.length = 0; bridge.state.look = { id: 'moved', title: 'Moved', project: 'garden' };
			await bridge.take(text); assert.match(all.at(-1), /not shown in Wabi any more/); assert.deepEqual(t3.calls.map(([name]) => name), ['t3_thread_read']); assert.equal(bridge.state.look, null);
		}
		// The person always hears in which chat they are.
		bridge.state.look = { id: 'letter', title: 'Letter', project: 'private' };
		await bridge.take('!limits'); assert.match(all.at(-2), /back in your own chat/);
		bridge.state.look = { id: 'beans', title: 'Beans', project: 'garden' };
		await bridge.take('!open 1'); assert.match(all.at(-1), /in your own chat with me/); assert.equal(bridge.state.look, null);
		t3.calls.length = 0; choice.write(null); await bridge.take('!chats'); assert.match(all.at(-1), /shows none of its chats/); assert.equal(t3.calls.length, 0);
	} finally { choice.write('all'); }
});
test('a message that is still being written is not shown', async () => {
	const items = [{ position: 1, type: 'user_message', createdBy: 'user', text: 'Plant beans' }, { position: 2, type: 'assistant_message', text: 'Whole words' }, { position: 3, type: 'assistant_message', status: 'running', text: 'Half a sent' }];
	const t3 = door({ t3_thread_read: () => ({ thread: { title: 'Garden', status: 'running', link: '[Garden](t3-thread://v2/env-1/garden)' }, items }) });
	const bridge = new Bridge({ ...base(), list: [{ id: 'garden', title: 'Garden' }] }, door({}), t3), all = said(bridge);
	await bridge.take('!open 1'); assert.match(all.at(-1), /Whole words$/); assert.doesNotMatch(all.join(), /Half/);
	items.splice(1, 1);
	await bridge.take('!open 1'); assert.match(all.at(-1), /It has not written anything yet/); assert.doesNotMatch(all.join(), /Half/);
});

test('two quick messages do not answer a question that was not shown yet', async () => {
	const t3 = door({ t3_pending_request: ({ action }) => action === 'list' ? { requestIds: ['q'] } : { questions: [{ id: 'a', question: 'Red?' }, { id: 'b', question: 'Delete the rest?' }] } });
	const bridge = new Bridge({ ...base(), thread: 't', run: 'r', asked: 'q' }, door({}), t3);
	await bridge.take('yes'); await bridge.take('yes');
	assert.deepEqual(bridge.state.form.answers, { a: 'yes' }); assert.match(bridge.state.outbox.at(-1), /did not take it/);
	bridge.state.outbox = []; t3.calls.length = 0;
	await bridge.take('no'); assert.deepEqual(t3.calls.at(-1)[1].answers, { a: 'yes (answered in Wabi, not in T3 Code)', b: 'no (answered in Wabi, not in T3 Code)' });
});
test('a question with room for its exact options only is left to T3 Code, because the answer could not say where it came from', async () => {
	for (const only of [{ allowCustomAnswer: false, options: [{ label: 'Delete' }] }, { options: [{ label: 'Delete', value: 'rm' }] }]) {
		const t3 = door({ t3_pending_request: ({ action }) => action === 'list' ? { requestIds: ['q'] } : { questions: [{ id: 'a', question: 'Sure?', ...only }] } });
		const bridge = new Bridge({ ...base(), thread: 't', run: 'r', asked: 'q' }, door({}), t3);
		await bridge.take('1'); assert.match(bridge.state.outbox.at(-1), /answer it in T3 Code/); assert(t3.calls.every(([, args]) => args.action !== 'respond'));
	}
});
test('a question that could not be read counts as not shown, and a chat that could not be read is still not written past', async () => {
	let broken = true;
	const t3 = door({ t3_thread_wait: () => ({ status: 'running', timedOut: true }), t3_thread_read: () => { if (broken) throw new Error('lost'); return { thread: { pendingRequestCount: 1 }, items: [] }; }, t3_pending_request: ({ action }) => { if (action === 'list') return { requestIds: ['q'] }; if (broken) throw new Error('lost'); return { questions: [{ id: 'a', question: 'Delete it?' }] }; } });
	const bridge = new Bridge({ ...base(), thread: 't', run: 'r', list: [{ id: 'x', title: 'X' }] }, door({}), t3), all = said(bridge);
	broken = false; t3.tool = ((tool) => async function (name, args) { if (args.action === 'read' && !this.once) { this.once = true; throw new Error('lost'); } return tool.call(this, name, args); })(t3.tool);
	await assert.rejects(bridge.follow()); assert(!bridge.state.asked);
	await bridge.follow(); assert.deepEqual(all, ['Delete it?']);
	broken = true; await assert.rejects(bridge.take('!open 1')); await bridge.take('yes'); assert.match(all.at(-1), /reading “X”/);
});
test('when no word comes back about answers, the person is not told that they were not sent', async () => {
	let pending = ['q'];
	const t3 = door({ t3_pending_request: ({ action }) => { if (action === 'list') return { requestIds: pending }; if (action === 'read') return { questions: [{ id: 'a', question: 'Red?' }] }; pending = []; throw new Error('connection lost'); } });
	const bridge = new Bridge({ ...base(), thread: 't', run: 'r', asked: 'q' }, door({}), t3), all = said(bridge);
	await assert.rejects(bridge.take('yes')); await bridge.take('hello'); assert.match(all.at(-1), /do not know if your answers arrived/);
});

const MODELS = [{ providerInstanceId: 'claudeAgent', displayName: 'Claude', models: [{ id: 'opus', label: 'Opus', options: [{ id: 'effort', values: ['low', 'medium', 'high'], default: 'medium' }] }, { id: 'sonnet', label: 'Sonnet', options: [{ id: 'depth', values: ['low', 'medium', 'high'], default: 'low' }, { id: 'fast', values: [false, true] }] }, { id: 'haiku', label: 'Haiku' }] }, { providerInstanceId: 'codex', displayName: 'Codex', models: [{ id: 'gpt', label: 'GPT' }] }, { providerInstanceId: 'off', displayName: 'Off', constraints: ['Provider instance is disabled.'], models: [{ id: 'x' }] }];
const caps = ({ search }) => ({ providers: MODELS.map((p) => ({ ...p, models: p.models.filter((m) => !search || `${m.id} ${m.label}`.toLowerCase().includes(search.toLowerCase())) })) });
test('chats on a linked machine are listed, read and changed there; a machine that is away is named', async () => {
	const selection = { instanceId: 'claudeAgent', model: 'opus', options: [{ id: 'effort', value: 'high' }, { id: 'fast', value: true }, { id: 'odd', value: 1 }] };
	const t3 = door({
		t3_environment_links: () => ({ links: [{ environmentId: 'z', label: 'Zephyr', status: 'reachable' }, { environmentId: 'o', label: 'Old [box]', status: 'expired' }] }),
		t3_thread_list: ({ environmentId }) => ({ threads: environmentId ? [row('same', { title: 'Far', waitingForInput: true })] : [row('same', { title: 'Near' })], nextCursor: null }),
		t3_thread_read: () => ({ thread: { title: 'Far', status: 'running', pendingRequestCount: 1, link: 'https://app.t3.codes/threads/z/same' }, items: [] }),
		t3_pending_request: () => ({ requestIds: [] }), t3_thread_configure: () => ({ modelSelection: selection }), orchestrator_capabilities: caps,
	});
	const bridge = new Bridge({ ...base(), thread: 'same' }, door({}), t3), all = said(bridge);
	await bridge.take('!chats');
	assert.match(all.at(-1), /^1 waits for you\.[\s\S]*1\. Far · waits for you · on Zephyr\n2\. Near · finished · your own chat with me\nOld  box  does not answer/);
	await bridge.take('!open 1'); assert.match(all.at(-1), /Reading only/); assert.equal(bridge.state.look.env, 'z');
	assert(t3.calls.filter(([name]) => name === 't3_thread_read' || name === 't3_pending_request').every(([, args]) => args.environmentId === 'z'));
	t3.calls.length = 0;
	await bridge.take('!model'); assert.match(all.at(-1), /“Far” runs on opus[\s\S]*1\. Opus\n2\. Sonnet\n3\. Haiku$/, 'only those of its own AI');
	await bridge.take('!model 2'); assert.match(all.at(-1), /“Far” runs on Sonnet from its next message on/);
	assert.deepEqual(t3.calls.at(-1), ['t3_thread_configure', { threadId: 'same', environmentId: 'z', modelSelection: { instanceId: 'claudeAgent', model: 'sonnet', options: { fast: true, depth: 'high' } } }], 'the effort and what both have stay');
	await bridge.take('!model opus'); assert.match(all.at(-1), /runs on Opus already/);
	await bridge.take('!effort low'); assert.match(all.at(-1), /Effort of “Far” is low/);
	assert(t3.calls.every(([, args]) => args.environmentId === 'z')); assert.equal(bridge.state.effort, undefined); assert.equal(bridge.state.model, undefined);
	t3.calls.length = 0; await bridge.take('!status');
	assert(t3.calls.every(([, args]) => !args.environmentId), 'the own chat is here');
});
test('the model of the own chat changes for this chat and for new ones; before there is one, every AI can be picked', async () => {
	const selection = { instanceId: 'claudeAgent', model: 'opus', options: [] };
	const t3 = door({ t3_thread_configure: () => ({ modelSelection: selection }), orchestrator_capabilities: caps, t3_project_list: () => ({ projects: [{ id: 'p', defaultModelSelection: selection }] }) });
	const bridge = new Bridge({ ...base(), thread: 't' }, door({}), t3), all = said(bridge);
	await bridge.take('!model 1'); assert.match(all.at(-1), /Send !model first/);
	await bridge.take('!model haiku'); assert.match(all.at(-1), /^Haiku from your next message on/);
	assert.deepEqual(t3.calls.at(-1)[1].modelSelection, { instanceId: 'claudeAgent', model: 'haiku', options: {} }); assert.deepEqual(bridge.state.model, { instanceId: 'claudeAgent', model: 'haiku' });
	await bridge.take('!model gpt'); assert.match(all.at(-1), /no model called “gpt” that this chat can change to/);
	await bridge.take('!model'); await bridge.take('!new'); await bridge.take('!model 2'); assert.match(all.at(-1), /Send !model first/, 'the numbers were for the other chat');
	await bridge.take('!model'); assert.match(all.at(-1), /A new chat with me runs on haiku[\s\S]*4\. Codex: GPT$/);
	await bridge.take('!model 4'); assert.deepEqual(bridge.state.model, { instanceId: 'codex', model: 'gpt' });
});
test('a chat with more rights than the helper is not changed, and the person hears why', async () => {
	const t3 = door({ t3_thread_configure: ({ modelSelection }) => { if (modelSelection) throw refused('Thread "x" runs in full-access/default, above this caller\'s auto/default limit.'); return { modelSelection: { instanceId: 'claudeAgent', model: 'opus' } }; }, orchestrator_capabilities: caps });
	const bridge = new Bridge({ ...base(), look: { id: 'x', title: 'X' } }, door({}), t3); said(bridge);
	for (const text of ['!model haiku', '!effort high']) await assert.rejects(bridge.take(text), (error) => error.refused && /Please do it in T3 Code/.test(error.message));
});
test('a linked machine without full access says so', async () => {
	const t3 = door({ t3_thread_configure: ({ modelSelection }) => { if (modelSelection) throw refused('It may change only threads that link started.'); return { modelSelection: { instanceId: 'claudeAgent', model: 'opus' } }; }, orchestrator_capabilities: caps });
	const bridge = new Bridge({ ...base(), look: { id: 'x', title: 'X', env: 'z' } }, door({}), t3); said(bridge);
	await assert.rejects(bridge.take('!model haiku'), /its link has no full access/);
});
test('long work is mentioned once, and quiet times are asked about less often', async () => {
	const t3 = door({ t3_thread_wait: () => ({ status: 'running', timedOut: true }), t3_thread_read: () => ({ thread: { pendingRequestCount: 0 }, items: [] }) });
	const bridge = new Bridge({ ...base(), thread: 't', run: 'r', since: Date.now() - 60_000 }, door({}), t3), all = said(bridge);
	await bridge.follow(); assert.deepEqual(all, []);
	bridge.state.since -= 600_000; await bridge.follow(); await bridge.follow(); assert.deepEqual(all, ['Still working on it.']);
	assert.equal(bridge.pace(), 2000);
	bridge.state.run = null; assert.equal(bridge.pace(), 3000);
	bridge.busyUntil -= 400_000; assert.equal(bridge.pace(), 5000);
	bridge.desk.updates.push({}); assert.equal(bridge.pace(), 500, 'an order is told as taken at once'); bridge.desk.updates.pop();
	bridge.state.dispatch.jobs.push({ id: 'j' }); assert.equal(bridge.pace(), 3000);
});
