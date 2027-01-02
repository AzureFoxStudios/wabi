import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
process.env.WABI_T3_STATE = join(mkdtempSync(join(tmpdir(), 'wabi-t3-')), 's.json');
const { chooseShown, Reader, Shown } = await import('../../frontend/static/computer/chats.mjs');
const { Door } = await import('../../frontend/static/computer/wabi-t3.mjs');
class SignedOut extends Error {}
const refused = (text) => Object.assign(new Error(text), { refused: true });
const door = (tools) => ({ calls: [], async tool(name, args = {}) { this.calls.push([name, args]); if (!tools[name]) throw new Error('Unknown tool'); return tools[name](args); } });
const row = (threadId, more = {}) => ({ threadId, title: threadId, projectId: 'p', status: 'completed', model: 'opus', providerInstanceId: 'claudeAgent', link: `[x](t3-thread://v2/env-1/${threadId})`, updatedAt: '2026-12-30T10:00:30Z', ...more });
const projects = () => ({ projects: [{ id: 'p', title: 'Garden' }, { id: 'q', title: 'Secret' }] });
const one = (threads, more = {}) => door({ t3_thread_list: () => ({ threads: threads(), nextCursor: null }), t3_project_list: projects, ...more });
const reader = (t3, show = 'all') => new Reader({ shown: { read: () => ({ show, told: true }) }, t3, log() {}, SignedOut });
const wants = (more = {}) => ({ list: null, looking: true, open: [], ...more });
const open = (more = {}) => ({ key: 'here|a', after: null, before: null, question: null, trouble: null, ...more });

test('nothing is read or sent before somebody looks, and nothing at all when the person said no', async () => {
	const t3 = one(() => [row('a')]), quiet = reader(t3);
	assert.deepEqual(await quiet.bring(), { shown: true, names: null, pages: [] });
	quiet.took(wants({ looking: false })); assert.equal((await quiet.bring()).names, null); assert.equal(quiet.due, false);
	quiet.took(undefined); assert.equal((await quiet.bring()).names, null, 'an older Wabi');
	const no = reader(t3, null); no.took(wants({ open: [open()] }));
	assert.deepEqual(await no.bring(), { shown: false, names: null, pages: [] });
	assert.equal(t3.calls.length, 0);
});

test('names come once, then only what changed; after a lost answer the whole list again', async () => {
	let threads = [row('a'), row('b', { status: 'running' }), row('c', { waitingForInput: true, settledAt: 'x' }), row('put-away', { settledAt: 'x' }), row('child', { relationshipToParent: 'subagent' })];
	const it = reader(one(() => threads)); await it.bring(); it.took(wants());
	assert(it.due);
	const first = (await it.bring()).names;
	assert.deepEqual([first.base, first.chats.map((chat) => [chat.key, chat.doing, chat.project])], [null, [['here|c', 'asks', 'Garden'], ['here|b', 'working', 'Garden'], ['here|a', 'finished', 'Garden']]]);
	assert.equal(first.chats[2].link, 'https://app.t3.codes/threads/env-1/a');
	it.took(wants({ list: 'L' })); assert.equal(it.due, false);
	assert.equal((await it.bring()).names, null);
	threads = [row('a', { title: 'New name' }), threads[1]]; it.lookedAt = 0;
	const next = (await it.bring()).names;
	assert.deepEqual([next.base, next.chats.map((chat) => chat.title), next.gone], ['L', ['New name'], ['here|c']]);
	it.unsure(); assert.equal((await it.bring()).names.chats.length, 2);
	// Wabi was restarted: its list is another one.
	it.took(wants({ list: 'L' })); it.took(wants({ list: null }));
	const again = (await it.bring()).names; assert.deepEqual([again.base, again.chats.length], [null, 2]);
});

test('only the chosen projects are shown, and a project of another machine is another one', async () => {
	const t3 = door({ t3_environment_links: () => ({ links: [{ environmentId: 'z', label: 'Zephyr', status: 'reachable' }, { environmentId: 'o', label: 'Old', status: 'expired' }] }),
		t3_thread_list: ({ environmentId }) => ({ threads: environmentId ? [row('far')] : [row('near'), row('hidden', { projectId: 'q' })] }), t3_project_list: projects, t3_thread_read: () => { throw new Error('not to be read'); } });
	const all = reader(t3); all.took(wants());
	const names = (await all.bring()).names;
	assert.deepEqual([names.chats.map((chat) => [chat.key, chat.machine]), names.away], [[['here|near', null], ['here|hidden', null], ['z|far', 'Zephyr']], ['Old']]);
	const some = reader(t3, [{ id: 'p' }]); some.took(wants({ open: [open({ key: 'here|hidden' }), open({ key: 'z|far' })] }));
	const brought = await some.bring();
	assert.deepEqual(brought.names.chats.map((chat) => chat.key), ['here|near']);
	assert.deepEqual(brought.pages, [], 'what is not on the list is not read, whoever asks');
});

test('an open chat is read without what is still being written, then only its news', async () => {
	let items = [{ position: 1, type: 'user_message', createdBy: 'user', text: 'Plant' }, { position: 2, type: 'user_message', createdBy: 'agent', text: 'From a chat' }, { position: 3, type: 'assistant_message', text: 'Done' }, { position: 4, type: 'assistant_message', status: 'running', runId: 'r', text: 'Half a sent' }, { position: 5, type: 'user_message', createdBy: 'user', text: 'And peas' }], earlierPosition = 1;
	const t3 = one(() => [row('a')], { t3_thread_read: ({ afterPosition, beforePosition }) => ({ thread: { activeRunId: 'r', pendingRequestCount: 0 }, hasMore: false, nextPosition: null, ...(beforePosition !== undefined ? {} : { earlierPosition }), items: items.filter((item) => afterPosition !== undefined ? item.position > afterPosition : beforePosition !== undefined ? item.position < beforePosition : true).map((item) => ({ updatedAt: '2026-12-30T10:00:00Z', ...item })) }) });
	const it = reader(t3); it.took(wants({ open: [open()] }));
	const [first] = (await it.bring()).pages;
	assert.deepEqual([first.messages.map((message) => [message.position, message.who]), first.earlier], [[[1, 'person'], [2, 'other'], [3, 'ai']], true]);
	const went = { list: 'L', open: [open({ after: 3 })] };
	it.took(wants(went)); assert.deepEqual((await it.bring()).pages, []); assert.equal(it.due, false);
	items = items.map(({ status, ...item }) => item.position === 4 ? { ...item, text: 'A whole sentence' } : item);
	const [news] = (await it.bring()).pages;
	assert.deepEqual([news.messages.map((message) => message.text), news.earlier], [['A whole sentence', 'And peas'], null]);
	it.took(wants({ list: 'L', open: [open({ after: 5, before: 2 })] })); assert(it.due);
	const [before] = (await it.bring()).pages; assert.deepEqual([before.messages.map((message) => message.text), before.earlier], [['Plant'], false]);
	// Words of a turn that broke off are all there will ever be.
	items = [{ position: 6, type: 'assistant_message', status: 'running', runId: 'old', text: 'Broke off' }];
	it.took(wants({ list: 'L', open: [open({ after: 5 })] })); assert.equal((await it.bring()).pages[0].messages[0].text, 'Broke off');
});

test('long words are spread over several reports', async () => {
	const items = Array.from({ length: 10 }, (_, n) => ({ position: n + 1, type: 'assistant_message', text: 'x'.repeat(20_000), updatedAt: '2026-12-30T10:00:00Z', textTruncated: n === 9 }));
	const it = reader(one(() => [row('a')], { t3_thread_read: ({ afterPosition = 0 }) => ({ thread: {}, items: items.filter((item) => item.position > afterPosition), hasMore: false }) }));
	it.took(wants({ open: [open()] }));
	const brought = await it.bring(), [page] = brought.pages;
	assert(Buffer.byteLength(JSON.stringify(brought)) < 150_000); assert.equal(page.messages.at(-1).position, 10); assert.equal(page.messages.at(-1).cut, true); assert.equal(page.earlier, true);
	it.took(wants({ list: 'L', open: [open({ after: 1 })] })); assert.equal((await it.bring()).pages[0].messages[0].position, 2, 'the oldest news first, so that nothing is left out');
});

test('a question is shown, and a chat that cannot be read says so once', async () => {
	let broken = null;
	const it = reader(one(() => [row('a')], { t3_thread_read: () => { if (broken) throw broken; return { thread: { pendingRequestCount: 1 }, items: [] }; }, t3_pending_request: ({ action }) => action === 'list' ? { requestIds: ['q'] } : { questions: [{ question: 'Red?', options: [{ label: 'Yes' }] }] } }));
	it.took(wants({ open: [open()] }));
	assert.equal((await it.bring()).pages[0].question, 'Red?\n1. Yes');
	broken = refused('gone');
	it.took(wants({ list: 'L', open: [open({ after: 3, question: 'Red?\n1. Yes' })] }));
	const [page] = (await it.bring()).pages; assert.equal(page.trouble, 'refused');
	it.took(wants({ list: 'L', open: [open({ after: 3, trouble: page.trouble })] })); assert.deepEqual((await it.bring()).pages, []);
	broken = new SignedOut('over'); await assert.rejects(it.bring(), SignedOut);
});

test('a line that breaks off with a big call gets the next one without chats, then smaller ones, and all names in the end', async () => {
	const it = reader(one(() => Array.from({ length: 250 }, (_, n) => row(`t${n}`, { title: `Chat ${n} ${'x'.repeat(60)}` })))); await it.bring(); it.took(wants());
	const size = (brought) => Buffer.byteLength(JSON.stringify(brought));
	assert(size(await it.bring()) > 50_000); it.lost();
	assert.deepEqual(await it.bring(), { shown: true, names: null, pages: [] }); it.took(wants());
	assert(size(await it.bring()) < 36_000); it.lost(); await it.bring(); it.took(wants());
	const seen = new Set(); let calls = 0, brought = await it.bring(); assert(size(brought) < 9000); assert.equal(brought.names.base, null);
	for (; brought.names; brought = await it.bring()) { for (const { key } of brought.names.chats) seen.add(key); it.took(wants({ list: 'L' })); calls += 1; assert(calls < 40); }
	assert.equal(seen.size, 250); assert.equal(it.due, false);
	it.carried = 0; it.part = 1; it.lost(); assert.equal(it.skip, false, 'a small call that got lost was not lost because of its size');
});

test('a slow chat does not take the turn of another one, nor put its machine to rest', async () => {
	const it = reader(one(() => [row('a'), row('b')], { t3_thread_read: () => ({ thread: {}, items: [{ position: 1, type: 'assistant_message', text: 'Words' }] }) })); await it.bring();
	it.turns.set('here|a', 5); it.took(wants({ open: [open(), open({ key: 'here|b' })] }));
	assert.deepEqual((await it.bring()).pages.map(({ key }) => key), ['here|b', 'here|a']);
});

test('after a refusal nothing is sent until Wabi says again that somebody looks', async () => {
	const it = reader(one(() => [row('a')])); await it.bring(); it.took(wants({ open: [open()] })); assert(it.due);
	it.refused(); assert.equal(it.due, false); assert.equal((await it.bring()).names, null);
	it.took(wants()); assert(it.due); it.took({ error: 'odd' }); it.took(wants()); assert.equal(it.due, false, 'not the same again at once');
});

test('a linked machine that is silent for a moment keeps its chats; one that hangs holds up nobody', async () => {
	let status = 'reachable';
	const t3 = door({ t3_environment_links: () => ({ links: [{ environmentId: 'z', label: 'Zephyr', status }] }), t3_thread_list: ({ environmentId }) => ({ threads: [row(environmentId ? 'far' : 'a')] }), t3_project_list: projects,
		t3_thread_read: ({ environmentId }) => environmentId ? Promise.reject(new Error('silent')) : { thread: {}, items: [{ position: 1, type: 'assistant_message', text: 'Near' }] } });
	const it = reader(t3); await it.bring(); it.took(wants()); assert.equal((await it.bring()).names.chats.length, 2); it.took(wants({ list: 'L' }));
	status = 'away'; it.lookedAt = 0; assert.equal((await it.bring()).names, null);
	const both = wants({ list: 'L', open: [open({ key: 'z|far' }), open()] });
	it.took(both); const { pages } = await it.bring();
	assert.deepEqual(pages.map((page) => [page.key, page.trouble, page.messages.length]), [['z|far', 'no_answer', 0], ['here|a', null, 1]]);
	const reads = () => t3.calls.filter(([name, args]) => name === 't3_thread_read' && args.environmentId).length, before = reads();
	it.took(both); await it.bring(); assert.equal(reads(), before, 'it rests');
	it.heard.set('z', 1); it.lookedAt = 0; it.took(wants({ list: 'L' }));
	const { names } = await it.bring(); assert.deepEqual([names.gone, names.away], [['z|far'], ['Zephyr']]);
});

test('the choice on the computer: all, some or none', async () => {
	const t3 = door({ t3_project_list: projects }), shown = new Shown(join(mkdtempSync(join(tmpdir(), 'wabi-t3-')), 'shown.json'));
	assert.deepEqual(shown.read(), { show: null, told: true }, 'nobody asked yet');
	const say = console.log; console.log = () => {};
	try {
		const with_ = async (...answers) => { await chooseShown(shown, t3, SignedOut, async () => answers.shift() ?? ''); assert.equal(shown.read().told, false); return shown.read().show; };
		assert.equal(await with_(''), 'all'); assert.equal(await with_('none'), null);
		assert.deepEqual(await with_('7', '2'), [{ id: 'q', title: 'Secret' }]);
	} finally { console.log = say; }
});

test('a new choice holds while the program runs: Wabi drops the old list first, also when T3 Code is silent', async () => {
	const shown = new Shown(join(mkdtempSync(join(tmpdir(), 'wabi-t3-')), 'shown.json')); shown.write('all', true);
	let silent = false;
	const it = new Reader({ shown, t3: one(() => { if (silent) throw new Error('silent'); return [row('a'), row('b', { projectId: 'q' })]; }), log() {}, SignedOut });
	it.took(wants()); assert.equal((await it.bring()).names.chats.length, 2); it.took(wants({ list: 'L' }));
	shown.write([{ id: 'q', title: 'Secret' }]); silent = true;
	assert.deepEqual(await it.bring(), { shown: false, names: null, pages: [] });
	assert.equal(shown.read().told, false, 'the call may still be lost');
	it.took(wants({ looking: false })); assert.equal(shown.read().told, true);
	it.took(wants({ open: [open()] })); assert.deepEqual(await it.bring(), { shown: true, silent: true, names: null, pages: [] });
	silent = false; it.lookedAt = 0;
	const brought = await it.bring(); assert.deepEqual([brought.names.base, brought.names.chats.map((chat) => chat.key), brought.pages], [null, ['here|b'], []]);
	// Chosen once more while the call was on its way.
	shown.write('all'); await it.bring(); shown.write(null); it.took(wants()); assert.deepEqual(shown.read(), { show: null, told: false });
});

test('a call stays within what Wabi takes, in any script, and holds no half characters', async () => {
	const items = Array.from({ length: 30 }, (_, n) => ({ position: n + 1, type: 'assistant_message', text: 'ก'.repeat(20_000), updatedAt: '2026-12-30T10:00:00Z' }));
	const threads = Array.from({ length: 250 }, (_, n) => row(`t${n}`, { title: `${'ก'.repeat(199)}😀` }));
	const it = reader(one(() => threads, { t3_thread_read: ({ afterPosition = 0 }) => ({ thread: { pendingRequestCount: 1 }, items: items.filter((item) => item.position > afterPosition), hasMore: false }), t3_pending_request: ({ action }) => action === 'list' ? { requestIds: ['q'] } : { questions: [{ question: 'ก'.repeat(9000) }] } }));
	const size = (brought) => Buffer.byteLength(JSON.stringify(brought));
	it.took(wants({ open: [open({ key: 'here|t0' }), open({ key: 'here|t1' })] }));
	const first = await it.bring(); assert(first.names.chats.length > 50); assert(size(first) < 150_000);
	assert.doesNotMatch(JSON.stringify(first), /\\ud8/); assert(it.due, 'what had no room comes at once');
	it.took(wants({ list: 'L', open: [open({ key: 'here|t0' }), open({ key: 'here|t1' })] }));
	const second = await it.bring(); assert.equal(second.pages[0].messages.at(-1).position, 30); assert(size(second) < 150_000);
	const beside = await it.bring(200_000); assert(size(beside) < 60_000); assert.equal(beside.pages[0].messages[0].cut, true);
});

test('a restart of T3 Code with two calls on their way is no ended sign-in', async () => {
	const real = globalThis.fetch;
	globalThis.fetch = async () => { await new Promise((done) => { setTimeout(done, 5); }); return new Response('', { status: 404 }); };
	try {
		const it = new Door('T3 Code', { t3: { url: 'x' } }, 't3'); Object.assign(it, { open: true, session: 's' });
		const both = await Promise.allSettled([it.tool('a'), it.tool('b')]);
		assert.deepEqual(both.map(({ reason }) => reason.message), ['T3 Code was restarted', 'T3 Code was restarted']); assert.equal(it.open, false);
	} finally { globalThis.fetch = real; }
});

test('two calls at once renew a sign-in once', async () => {
	const real = globalThis.fetch; let renewed = 0;
	globalThis.fetch = async (url, { body }) => {
		if (url === 'token') { renewed += 1; await new Promise((done) => { setTimeout(done, 5); }); return Response.json({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 }); }
		const { id, method } = JSON.parse(body);
		return id ? Response.json({ id, result: method === 'tools/call' ? { structuredContent: { ok: true } } : {} }) : new Response('');
	};
	try {
		const it = new Door('T3 Code', { t3: { url: 'x', tokenUrl: 'token', refresh: 'r1', until: 0 } }, 't3');
		await Promise.all([it.tool('a'), it.tool('b')]); assert.equal(renewed, 1);
	} finally { globalThis.fetch = real; }
});

test('an answer that is being written goes out piece by piece, and never beside the whole one', async () => {
	let last = { position: 4, type: 'assistant_message', status: 'running', runId: 'r', text: 'ถั่ว' }, doing = null, run = 'r', there = 'p';
	const t3 = one(() => [row('a')], { t3_thread_read: ({ view, afterPosition }) => view === 'activity' ? { thread: { projectId: there }, items: [doing] } : ({ thread: { projectId: 'p', activeRunId: run }, items: last && !(afterPosition >= last.position) ? [last] : [], hasMore: false }) });
	const it = reader(t3), wanted = wants({ list: 'L', open: [open({ after: 3 })] });
	const next = async (missing = []) => { await it.bring(); const { growing } = it.growing(50_000); it.took(wanted, missing); return growing?.map(({ from, text, doing, position }) => [position, from, text, doing]); };
	it.took(wanted); assert.equal(await next(undefined), undefined, 'an older Wabi is told nothing');
	it.took(wanted, []); assert(!it.grown);
	assert.deepEqual(await next(), [[4, 0, 'ถั่ว', 'writing']]); assert(it.grown);
	last.text = 'ถั่ว and peas'; assert.deepEqual(await next(), [[4, 4, ' and peas', 'writing']]);
	assert.deepEqual(await next(['here|a']), [[4, 13, '', 'writing']]);
	assert.deepEqual(await next(), [[4, 0, 'ถั่ว and peas', 'writing']], 'Wabi lost the beginning');
	last.text = 'Rather'; assert.deepEqual(await next(), [[4, 0, 'Rather', 'writing']], 'written anew');
	last.text = 'Rather corn'; await it.bring(); it.growing(50_000); it.lost(); it.skip = false; assert.deepEqual(await next(), [[4, 6, ' corn', 'writing']], 'the call broke off: on from what is sure');
	// It is whole: that goes out at once, and nothing of the half one with it.
	last = { ...last, status: 'completed', text: 'Rather corn.' };
	const { pages } = await it.bring(); assert.equal(pages[0].messages[0].text, 'Rather corn.');
	assert.deepEqual(it.growing(50_000).growing, [[null, 'thinking']].map(([position, now]) => ({ key: 'here|a', position, from: 0, after: '', text: '', doing: now }))); it.took(wanted, []);
	// Without words yet: what it does, and never with what.
	last = null; doing = { type: 'command_execution', status: 'running', text: 'curl -H secret' };
	await next(); assert.deepEqual(await next(), [[null, 0, '', 'command']]);
	there = 'q'; await next(); assert.deepEqual(await next(), [[null, 0, '', 'thinking']], 'moved between the two readings'); there = 'p';
	run = null; assert.deepEqual(await next(), []);
});

test('a growing answer keeps within its room, and goes nowhere once the person took it back', async () => {
	const long = 'ก'.repeat(19_000), choice = { show: 'all', told: true };
	const t3 = one(() => [row('a'), row('b')], { t3_thread_read: ({ threadId }) => ({ thread: { projectId: 'p', activeRunId: 'r' }, items: [{ position: 4, type: 'assistant_message', status: 'running', runId: 'r', text: threadId === 'a' ? long : 'Short' }], hasMore: false }) });
	const it = new Reader({ shown: { read: () => ({ ...choice }) }, t3, log() {}, SignedOut }), wanted = wants({ list: 'L', open: [open({ after: 3 }), open({ key: 'here|b', after: 3 })] });
	it.took(wanted, []);
	const has = { 'here|a': '', 'here|b': '' };
	for (let n = 0; n < 4; n++) {
		await it.bring(); const { growing } = it.growing(20_000);
		assert(Buffer.byteLength(JSON.stringify(growing)) < 21_000);
		assert.deepEqual(growing.map(({ key }) => key), ['here|a', 'here|b'], 'one that has to wait is still named');
		for (const { key, from, text } of growing) { assert.equal(from, [...has[key]].length); has[key] += text; }
		it.took(wanted, []);
	}
	assert.deepEqual([has['here|a'] === long, has['here|b']], [true, 'Short']);
	// It broke off with a lot on it: the next call goes without, and then with less.
	it.gave.clear(); await it.bring(); it.growing(100_000); it.lost(); assert(it.skip);
	await it.bring(); assert.deepEqual(it.growing(100_000), { quiet: true }); it.took(wanted, []);
	await it.bring(); assert(Buffer.byteLength(JSON.stringify(it.growing(100_000))) < 36_000); it.took(wanted, []); assert(it.grown);
	choice.told = false; await it.bring(); assert.deepEqual(it.growing(100_000), { growing: [] }); assert(!it.grown);
	// A read that nobody waits for any more changes nothing.
	choice.told = true; it.took(wanted, []); await it.bring(); it.halt();
	assert.equal(await it.page(open({ after: 3 }), { threadId: 'a', projectId: 'p' }, 9000, true, { over: true }), null); assert.equal(it.now.size, 0);
	// Taken back in the middle of a round.
	const was = it.page; it.page = async (...all) => { const page = await was.apply(it, all); choice.show = null; return page; };
	await it.bring(); assert(!JSON.stringify(it.growing(100_000)).includes('ก'));
});

test('whole messages do not wait for what the chat does next', async () => {
	let asks = 0;
	const t3 = one(() => [row('a')], { t3_thread_read: ({ view }) => { if (view === 'activity') { asks += 1; return new Promise(() => {}); } return { thread: { projectId: 'p', activeRunId: 'r' }, items: [{ position: 4, type: 'assistant_message', text: 'Whole.' }], hasMore: false }; } });
	const it = reader(t3); it.took(wants({ list: 'L', open: [open({ after: 3 })] }), []);
	const began = Date.now(); assert.equal((await it.bring()).pages[0].messages[0].text, 'Whole.'); assert(Date.now() - began < 1000); assert.equal(asks, 1);
	assert.equal(it.growing(1000).growing[0].doing, 'thinking');
});

test('a long answer gets over a line that breaks off with much', async () => {
	let status = 'running'; const long = 'ก'.repeat(19_000), wanted = wants({ list: 'L', open: [open({ after: 3 })] });
	const it = reader(one(() => [row('a')], { t3_thread_read: () => ({ thread: { projectId: 'p', activeRunId: 'r' }, items: [{ position: 4, type: 'assistant_message', status, runId: 'r', text: long }], hasMore: false }) }));
	it.took(wanted, []);
	let has = '';
	for (let n = 0; n < 60 && has !== long; n++) {
		await it.bring(); const said = it.growing(200_000);
		if (Buffer.byteLength(JSON.stringify(said)) > 12_000) { it.lost(); continue; }
		for (const { from, text } of said.growing ?? []) { assert(from <= has.length); has = has.slice(0, from) + text; }
		it.took(wanted, []);
	}
	assert(has === long);
	// The finished one is not cut short because of that.
	it.lost(); it.took(wanted, []); await it.bring(); status = 'completed';
	it.carried = it.grew = 20_000; it.part = it.bit = 1; it.lost(); assert.deepEqual([it.part, it.bit], [1, 0.25]); for (let n = 0; n < 3; n++) it.lost(); assert(it.part < 1, 'then it was not that'); it.part = 1; it.skip = false;
	const [whole] = (await it.bring()).pages[0].messages; assert(whole.text === long && !whole.cut);
});
