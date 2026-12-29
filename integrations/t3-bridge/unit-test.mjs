import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const box = mkdtempSync(join(tmpdir(), 'wabi-t3-'));
process.env.WABI_T3_STATE = join(box, 's.json'); process.env.T3CODE_HOME = box;
const { Bridge, split } = await import('../../frontend/static/computer/wabi-t3.mjs');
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
test('a question is shown once and a number answers it', async () => {
	const said = []; const t3 = door({ t3_thread_wait: () => ({ status: 'running', timedOut: true }), t3_thread_read: () => ({ thread: { pendingRequestCount: 1 }, items: [] }), t3_pending_request: ({ action }) => action === 'list' ? { requestIds: ['q'] } : action === 'read' ? { questions: [{ id: 'one', question: 'Which?', options: [{ label: 'Peas' }, { label: 'Beans' }] }] } : {} });
	const bridge = new Bridge({ ...base(), thread: 't', run: 'r' }, door({}), t3); bridge.say = (text) => said.push(text);
	await bridge.follow(); await bridge.follow(); assert.deepEqual(said, ['Which?\n1. Peas\n2. Beans']);
	await bridge.take('2'); assert.deepEqual(t3.calls.at(-1)[1].answers, { one: 'Beans' });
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
