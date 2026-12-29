import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chooseDispatch, Desk, limitsText, readLimits, webLink } from '../../frontend/static/computer/dispatch.mjs';

class SignedOut extends Error {}
const refused = (text) => Object.assign(new Error(text), { refused: true });
const box = realpathSync(mkdtempSync(join(tmpdir(), 'wabi-dispatch-')));
const GARDEN = join(box, 'garden'), OTHER = join(box, 'other');
mkdirSync(GARDEN); mkdirSync(OTHER);
const LINK = '[Beans (GPT)](t3-thread://v2/env-1/mcp:launch:1)';
const later = Date.now() + 3_600_000;
const limit = (usedPercent, id = 'primary') => [{ provider: 'codex', checkedAtMillis: Date.now(), windows: [{ id, windowMinutes: 300, usedPercent, resetsAtMillis: later }] }];

/** A Wabi and a T3 Code that remember what was asked of them. */
function world({ thread = {}, limits = [], run = { status: 'completed' }, items = [], from = [{ id: 7, name: 'rosie' }], post, refuses = [] } = {}) {
	const w = { said: [], posts: [], reports: [], calls: [], queue: [], saves: 0, run, items, selection: { instanceId: 'codex', model: 'gpt', options: [{ id: 'serviceTier', value: 'priority' }] } };
	const t = { threadId: 'mcp:launch:1', projectId: 'p1', title: 'Beans (GPT)', link: LINK, providerInstanceId: 'codex', model: 'gpt', status: 'completed', worktreePath: null, parentThreadId: null, pendingRequestCount: 0, updatedAt: 'x', ...thread };
	const tools = {
		orchestrator_capabilities: () => ({ providers: [{ providerInstanceId: 'codex', driverKind: 'codex', models: [{ id: 'gpt', options: [{ id: 'reasoningEffort', values: ['low', 'medium', 'high', 'max'], default: 'low' }, { id: 'serviceTier', values: ['default', 'priority'] }] }] }, { providerInstanceId: 'claudeAgent', driverKind: 'claudeAgent' }] }),
		t3_thread_configure: ({ modelSelection }) => { if (modelSelection) w.selection = { ...modelSelection, options: Object.entries(modelSelection.options).map(([id, value]) => ({ id, value })) }; return { modelSelection: w.selection }; },
		t3_project_list: () => ({ projects: [{ id: 'p1', title: 'Garden', workspaceRoot: GARDEN }, { id: 'p2', title: 'Other', workspaceRoot: OTHER }] }),
		t3_thread_list: () => ({ threads: [t, { ...t, threadId: 'c', providerInstanceId: 'claudeAgent' }, { ...t, threadId: 'o', projectId: 'p2' }, { ...t, threadId: 's', parentThreadId: 'mcp:launch:1' }] }),
		t3_thread_read: ({ view }) => view ? { items: w.items, nextPosition: null } : { thread: { ...t, latestRunId: 'r1' }, items: [{ position: 4 }] },
		t3_thread_send: () => ({ runId: 'r1' }), t3_thread_launch: () => ({ threadId: 'mcp:launch:9', runId: 'r1' }),
		t3_thread_wait: () => w.run, t3_pending_request: () => ({ requestIds: [] }),
	};
	const t3 = { async tool(name, args) { w.calls.push([name, args]); if (refuses.includes(name) && args) throw refused('not for you'); return tools[name](args ?? {}); } };
	const wabi = { async tool(name, args) {
		if (name === 'sync_computer') { w.reports.push(structuredClone(args.report)); return { requests: w.queue.splice(0) }; }
		if (name === 'read_thread') return { total: w.posts.length, items: w.posts.map((text) => ({ text })) };
		if (name === 'post_in_thread') { if (post) post(w, args); else w.posts.push(args.body); return {}; }
		throw new Error(name);
	} };
	w.state = { dispatch: { computerId: 'laptop', from, model: { instanceId: 'codex', model: 'gpt' }, folders: [{ projectId: 'p1', title: 'Garden', root: GARDEN, real: GARDEN }] } };
	w.desk = () => new Desk({ state: w.state, wabi, t3, SignedOut, save: () => w.saves++, say: (text) => w.said.push(text), log: () => {}, limits: () => limits });
	w.asked = (name) => w.calls.filter(([called]) => called === name).map(([, args]) => args);
	return w;
}
const order = (more = {}) => ({ requestId: '12345678-aaaa', askedBy: 'rosie', askedById: 7, kind: 'send', sessionId: 'mcp:launch:1', instructions: 'Count the beans', origin: { roomId: 'ch_1', threadId: 'post_1', postId: 'post_2', postText: 'GPT, count them please' }, ...more });

test('only GPT sessions of approved projects are reported, with a link that opens in a browser', async () => {
	const w = world(); await w.desk().round();
	assert.deepEqual(w.reports[0].projects, [{ projectId: 'p1', title: 'Garden' }]);
	assert.deepEqual(w.reports[0].sessions.map((s) => s.sessionId), ['mcp:launch:1']);
	assert.equal(w.reports[0].sessions[0].link, 'https://app.t3.codes/threads/env-1/mcp%3Alaunch%3A1');
	assert.equal(webLink('https://app.t3.codes/threads/e/x', 'x'), 'https://app.t3.codes/threads/e/x', 'the one T3 Code gives is used as it is');
	assert.equal(webLink(undefined, 'x'), 'https://app.t3.codes/');
});
test('an order reaches the exact session once and its answer comes back to the thread', async () => {
	const w = world({ run: { timedOut: true, status: 'running' }, items: [{ runId: 'r0', type: 'assistant_message', text: 'older' }, { runId: 'r1', type: 'assistant_message', text: 'Seven, says @claude' }] });
	const desk = w.desk(); w.queue.push(order()); await desk.round();
	const [sent] = w.asked('t3_thread_send');
	assert.deepEqual([sent.threadId, sent.mode, sent.clientRequestId], ['mcp:launch:1', 'queue', 'wabi-12345678-aaaa']);
	assert(sent.message.includes('> GPT, count them please') && sent.message.includes('Count the beans'));
	await desk.round(); assert.equal(w.reports.at(-1).updates.at(-1).stage, 'working');
	assert.equal(w.posts.length, 1, 'the thread has the link as soon as the work starts'); assert(w.posts[0].startsWith('**Started** · [Beans (GPT)](https://app.t3.codes/threads/env-1/')); w.posts.length = 0;
	w.run = { status: 'completed' }; await desk.round(); await desk.round(); await desk.round();
	assert.equal(w.asked('t3_thread_send').length, 1); assert.equal(w.posts.length, 1);
	assert(w.posts[0].startsWith('**Done** · [Beans (GPT)](https://app.t3.codes/threads/env-1/')); assert(w.posts[0].includes('Seven')); assert(!w.posts[0].includes('older'));
	assert(!w.posts[0].includes('@claude'), 'an answer calls no other AI');
	assert.equal(w.reports.flatMap((r) => r.updates).at(-1).stage, 'done');
});
test('what is not allowed here is not sent, whatever Wabi says', async () => {
	for (const [setting, asked, why] of [
		[{}, { askedBy: 'chatgpt', askedById: 8 }, /takes no orders from chatgpt/],
		[{}, { askedById: 8 }, /takes no orders from rosie/], // the same name, another account
		[{}, { askedById: undefined }, /takes no orders/],
		[{ thread: { providerInstanceId: 'claudeAgent' } }, {}, /not a GPT session/],
		[{ thread: { projectId: 'p2' } }, {}, /not approved/],
		[{ thread: { worktreePath: OTHER } }, {}, /not approved/],
		[{}, { kind: 'start', projectId: 'p2', title: 'x' }, /not approved/],
	]) {
		const w = world(setting); w.queue.push(order(asked)); await w.desk().round();
		assert.equal(w.asked('t3_thread_send').length + w.asked('t3_thread_launch').length, 0);
		assert.match(w.posts[0], why); assert(w.posts[0].startsWith('**Not sent**'));
	}
});
test('an AI that was renamed is still the same one', async () => {
	const w = world(); w.queue.push(order({ askedBy: 'daisy' })); await w.desk().round();
	assert.equal(w.asked('t3_thread_send').length, 1);
});
test('the dispatcher is chosen from the AIs that are signed in, and kept by account', async () => {
	const state = {}, answers = ['2', '1', '1'];
	const wabi = { tool: async () => ({ requests: [], ais: [{ id: 5, name: 'chatgpt' }, { id: 7, name: 'rosie' }] }) };
	const t3 = { tool: async (name) => name === 't3_project_list' ? { projects: [{ id: 'p1', title: 'Garden', workspaceRoot: GARDEN }] } : { providers: [{ providerInstanceId: 'codex', driverKind: 'codex', models: [{ id: 'gpt' }] }] } };
	await chooseDispatch(state, wabi, t3, async () => answers.shift(), () => {});
	assert.deepEqual(state.dispatch.from, [{ id: 7, name: 'rosie' }]);
	await assert.rejects(chooseDispatch(state, wabi, t3, async () => '', () => {}), /No such AI/);
});
test('an approved folder that was replaced by another is not approved any more', async () => {
	const w = world(); w.state.dispatch.folders[0].real = join(box, 'gone');
	w.queue.push(order()); await w.desk().round();
	assert.deepEqual(w.reports[0].projects, []); assert.equal(w.asked('t3_thread_send').length, 0);
});
test('a new session is named, supervised and reported with its id and link', async () => {
	const w = world({ run: { timedOut: true } }); const desk = w.desk();
	w.queue.push(order({ kind: 'start', projectId: 'p1', title: 'Peas (GPT)' })); await desk.round(); await desk.round();
	const [made] = w.asked('t3_thread_launch');
	assert.deepEqual([made.title, made.runtimeMode, made.projectId, made.modelSelection.model], ['Peas (GPT)', 'approval-required', 'p1', 'gpt']);
	const told = w.reports.at(-1).updates.at(-1);
	assert.deepEqual([told.sessionId, told.link], ['mcp:launch:9', 'https://app.t3.codes/threads/env-1/mcp%3Alaunch%3A9']);
	assert.equal(w.posts.length, 1); assert(w.posts[0].startsWith(`**Started** · [Peas (GPT)](${told.link})`));
	assert(!w.posts[0].includes('Effort'), 'an older Wabi says nothing about it');
});
test('a session starts on the effort that was asked for, and the thread hears who chose it', async () => {
	for (const [effort, effortFrom, said] of [['high', 'hurry', /Effort: high, because it sounded urgent/], ['low', 'said', /Effort: low, as you said/]]) {
		const w = world({ run: { timedOut: true } });
		w.queue.push(order({ kind: 'start', projectId: 'p1', title: 'Peas (GPT)', effort, effortFrom })); await w.desk().round();
		assert.deepEqual(w.asked('t3_thread_launch')[0].modelSelection, { instanceId: 'codex', model: 'gpt', options: { reasoningEffort: effort } });
		assert.match(w.posts[0], said);
	}
	const odd = world({ run: { timedOut: true } }); odd.state.dispatch.model = { instanceId: 'codex', model: 'unknown' };
	odd.queue.push(order({ kind: 'start', projectId: 'p1', title: 'x', effort: 'high', effortFrom: 'said' })); await odd.desk().round();
	assert.deepEqual(odd.asked('t3_thread_launch')[0].modelSelection, { instanceId: 'codex', model: 'unknown' });
	assert.match(odd.posts[0], /could not set it to high/, 'it does not claim what did not happen');
});
test('work goes on when T3 Code does not let the effort be set, and the thread hears that', async () => {
	for (const more of [{ kind: 'start', projectId: 'p1', title: 'x' }, {}]) {
		const w = world({ run: { timedOut: true }, refuses: ['orchestrator_capabilities', 't3_thread_configure'] });
		w.queue.push(order({ effort: 'high', effortFrom: 'said', ...more })); await w.desk().round();
		assert.equal(w.asked('t3_thread_send').length + w.asked('t3_thread_launch').length, 1);
		assert.match(w.posts[0], /^\*\*Started\*\*[\s\S]*could not set it to high/);
	}
});
test('a session that exists gets another effort only when asked, and keeps its other options', async () => {
	const w = world({ thread: { activeRunId: 'r0' }, run: { timedOut: true } }); w.queue.push(order({ effort: 'high', effortFrom: 'said' })); await w.desk().round();
	const names = w.calls.map(([name]) => name);
	assert(names.lastIndexOf('t3_thread_configure') < names.indexOf('t3_thread_send'), 'before the order');
	assert.deepEqual(w.asked('t3_thread_configure').at(-1), { threadId: 'mcp:launch:1', modelSelection: { instanceId: 'codex', model: 'gpt', options: { serviceTier: 'priority', reasoningEffort: 'high' } } });
	assert.match(w.posts[0], /still busy/); assert.match(w.posts[0], /Effort: high, as you said/);
	const same = world(); same.queue.push(order()); await same.desk().round();
	assert.equal(same.asked('t3_thread_configure').length, 0);
});
test('an empty subscription stops an order before it is sent; one window of another model does not', async () => {
	const w = world({ limits: limit(100) }); w.queue.push(order()); await w.desk().round();
	assert.equal(w.asked('t3_thread_send').length, 0); assert.match(w.posts[0], /nothing left/); assert.match(w.said[0], /0% left/);
	const other = world({ limits: limit(100, 'special_model') }); other.queue.push(order()); await other.desk().round();
	assert.equal(other.asked('t3_thread_send').length, 1);
});
test('a failure and a wish for permission come back as blockers, once each', async () => {
	const w = world({ thread: { pendingRequestCount: 1 }, run: { timedOut: true }, items: [{ runId: 'r1', type: 'error', text: 'You’ve hit your usage limit.' }] });
	const desk = w.desk(); w.queue.push(order()); await desk.round(); await desk.round(); await desk.round();
	assert.match(w.posts.shift(), /^\*\*Started\*\*/);
	assert.equal(w.posts.length, 1); assert.match(w.posts[0], /Waiting for you/); assert.match(w.posts[0], /permission/);
	w.run = { status: 'failed' }; await desk.round(); await desk.round();
	assert.equal(w.posts.length, 2); assert.match(w.posts[1], /^\*\*Blocked\*\*/); assert.match(w.posts[1], /usage limit/);
});
test('after a restart nothing is sent or posted twice', async () => {
	let broken = true;
	const w = world({ items: [{ runId: 'r1', type: 'assistant_message', text: 'Seven' }], post: (at, args) => { at.posts.push(args.body); if (broken) { broken = false; throw new Error('connection lost'); } } });
	w.queue.push(order()); await assert.rejects(w.desk().round());
	w.state = structuredClone(w.state); w.queue.push(order()); const next = w.desk(); await next.round(); await next.round();
	assert.equal(w.asked('t3_thread_send').length, 1); assert.deepEqual(w.posts.map((text) => text.match(/\*\*(\w+)/)[1]), ['Started', 'Done']);
});
test('a refused post is kept, and the owner hears of it once in the private chat', async () => {
	let full = true;
	const w = world({ items: [{ runId: 'r1', type: 'assistant_message', text: 'Seven' }], post: (at, args) => { if (full) throw refused('Waiting for a person to write here'); at.posts.push(args.body); } });
	w.queue.push(order()); const desk = w.desk(); await desk.round(); await desk.round(); await desk.round();
	assert.equal(w.said.length, 1); assert.match(w.said[0], /Started/);
	full = false; w.state.dispatch.jobs[0].quiet = 0; await desk.round(); assert.equal(w.posts.length, 2); assert.match(w.posts[1], /Seven/);
});
test('a low window is told once, and an odd file is left out', async () => {
	const w = world({ limits: limit(93) }); const desk = w.desk(); await desk.round(); await desk.round();
	assert.equal(w.said.length, 1); assert.match(w.said[0], /Codex \(the GPT sessions\) has 7% left/);
	const folder = join(box, 'caches'); mkdirSync(folder);
	writeFileSync(join(folder, 'broken.json'), '{'); writeFileSync(join(folder, 'none.json'), '{"usageLimits":null}');
	writeFileSync(join(folder, 'codex.json'), JSON.stringify({ usageLimits: { checkedAt: '2026-12-26T08:00:00Z', windows: [{ id: 'primary', usedPercent: 40, windowDurationMins: 300, resetsAt: '2020-01-01T00:00:00Z' }, { id: 'a sentence', usedPercent: 1 }] } }));
	const found = readLimits(folder); assert.equal(found.length, 1); assert.equal(found[0].windows.length, 1);
	assert.match(limitsText(found), /started anew since/, 'an old percentage is not shown for a new window');
	assert.deepEqual(readLimits(join(box, 'nowhere')), []);
});
