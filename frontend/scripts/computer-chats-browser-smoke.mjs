// "Your computer" in the DMs, in the real app and with an empty server of its own: the real
// program for the computer reads a pretend T3 Code (two machines, made-up chats), and its owner
// finds, reads and leaves chats at the width of a computer and of a phone. Also: news comes by
// itself, an answer grows while it is written, markup in a chat stays text and loads nothing, every
// language, a computer that keeps its chats to itself, and another member who sees none of it. And
// writing: only where the computer allows it, once on a line that breaks off, and what T3 Code refuses.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { Reader } from '../static/computer/chats.mjs';
import { head, Writer } from '../static/computer/words.mjs';
import { AiAppClient } from './ai-app-client.mjs';
import { startApp } from './signed-in-page.mjs';
import { openDmHub } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api, server } = app;
const ok = (what) => console.log(`ok  ${what}`);
async function done(answer, what) {
	const { status, body } = await answer;
	assert.ok(status < 300, `${what}: ${status} ${JSON.stringify(body)}`);
	return body;
}
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const PICTURE = 'https://pictures.example/seen.png';

// ── A pretend T3 Code ───────────────────────────────────────────────────────
const row = (threadId, title, more = {}) => ({ threadId, title, projectId: 'garden', status: 'completed', model: 'claude-opus', providerInstanceId: 'claudeAgent', link: `[x](t3-thread://v2/env-1/${threadId})`, updatedAt: ago(200), ...more });
const here = [
	row('board', 'Seed swap: who brings what', { status: 'running', waitingForInput: true, updatedAt: ago(2) }),
	row('beds', 'Raised beds, the drawings', { status: 'running', updatedAt: ago(0) }),
	row('water', 'Watering plan for August', { updatedAt: ago(60) }),
	...Array.from({ length: 14 }, (_, n) => row(`old-${n}`, `Notes from week ${n + 20}, with a rather long name that does not fit`, { updatedAt: ago(3000 + n * 1440) }))
];
const there = [row('greenhouse', 'Greenhouse: the door sticks', { status: 'waiting', updatedAt: ago(14) })];
const words = {
	board: [
		...Array.from({ length: 34 }, (_, n) => ({ position: n + 1, type: n % 2 ? 'assistant_message' : 'user_message', createdBy: 'user', text: `Line ${n + 1} of the seed swap. ${'Beans, peas and a little dill. '.repeat(n % 5)}` })),
		{ position: 35, type: 'assistant_message', text: `Markup.\n\n![x](${PICTURE}) <img src="${PICTURE}">\n[a link](https://links.example)` },
		{ position: 36, type: 'user_message', createdBy: 'user', text: 'The swap is on Saturday at two, in the hall behind the garden. Who brings what?' },
		{ position: 37, type: 'assistant_message', text: 'Seven people wrote back so far. I put them in one list and leave out what we already have twice.' },
		{ position: 38, type: 'user_message', createdBy: 'user', text: 'Good. Ask in the other chat how many tables we get, and keep one free for people who turn up with something nobody expected.' },
		{ position: 39, type: 'assistant_message', text: 'Asked. The drawing for the beds shows six tables along the wall. One of them stays empty then.' },
		{ position: 40, type: 'user_message', createdBy: 'user', text: 'And tomatoes? Everybody wants those.' },
		{ position: 41, type: 'user_message', createdBy: 'agent', text: 'From the chat about beds: we have room for six.' },
		{ position: 42, type: 'assistant_message', text: 'Here is the list.\n\n- Ann: beans, and the last tomatoes\n- Ben: peas\n- Mia: dill and a box of jars\n- Tom: nothing yet, he looks tonight' },
		{ position: 43, type: 'assistant_message', status: 'running', runId: 'now', text: 'Half a sent' }
	],
	water: [{ position: 1, type: 'user_message', createdBy: 'user', text: 'It is going to be dry. Who waters when?' }, { position: 2, type: 'assistant_message', text: 'Two people a week, in the evening. Ann and Tom take the first one.\n\nThe barrel by the shed holds enough for three days. Shall I ask the others for the weeks after that?' }],
	beds: [{ position: 1, type: 'assistant_message', text: 'Six beds, all the same size.' }],
	greenhouse: [{ position: 1, type: 'user_message', createdBy: 'user', text: 'The door sticks.' }, { position: 2, type: 'assistant_message', text: 'It is the lower hinge.' }]
};
const sent = [], answers = [];
const questions = [
	{ id: 'Who may take the last tomatoes?', question: 'Who may take the last tomatoes?', options: [{ label: 'Whoever asks first', description: 'I write it under the list' }, { label: 'Ann', description: 'She asked for them last week' }] },
	{ id: 'two', question: 'What do we put on the table that stays empty?', options: [{ label: 'Jars', description: 'Jars' }, { label: 'Pens and labels', description: 'Pens and labels' }], multiSelect: true }
];
let pending = true;
const t3 = { async tool(name, args = {}) {
	if (name === 't3_environment_links') return { links: [{ environmentId: 'z', label: 'Shed laptop', status: 'reachable' }, { environmentId: 'o', label: 'Attic box', status: 'expired' }] };
	if (name === 't3_thread_list') return { threads: args.environmentId ? there : here, nextCursor: null };
	if (name === 't3_project_list') return { projects: [{ id: 'garden', title: 'Garden' }] };
	if (name === 't3_pending_request') {
		if (args.action === 'list') return { requestIds: pending ? ['q'] : [] };
		if (args.action === 'respond') { answers.push(args.answers); pending = false;
			words.board.push({ position: 44, type: 'user_message', createdBy: 'agent', messageId: `async-answer:${args.requestId}`, text: questions.map(({ id, question }) => `${question}\n${args.answers[id]}`).join('\n\n') });
		 Object.assign(here.find(({ threadId }) => threadId === 'board'), { waitingForInput: false, status: 'running' }); return {}; }
		return { questions };
	}
	if (name === 't3_thread_send') {
		if (args.threadId === 'beds') throw Object.assign(new Error('Thread runs above this caller'), { refused: true });
		const same = sent.findIndex((one) => one.clientRequestId === args.clientRequestId);
		if (same >= 0) return { messageId: `m${same}` };
		sent.push(args);
		words[args.threadId].push({ position: words[args.threadId].length + 1, type: 'user_message', createdBy: 'agent', messageId: `m${sent.length - 1}`, text: args.message });
		return { messageId: `m${sent.length - 1}` };
	}
	if (name === 't3_thread_read') {
		const all = (words[args.threadId] ?? []).map((item) => ({ updatedAt: ago(5), ...item }));
		const fits = all.filter((item) => args.afterPosition !== undefined ? item.position > args.afterPosition : args.beforePosition !== undefined ? item.position < args.beforePosition : true);
		const items = args.afterPosition !== undefined ? fits.slice(0, args.limit) : fits.slice(-args.limit);
		return { thread: { activeRunId: 'now', pendingRequestCount: args.threadId === 'board' && pending ? 1 : 0 }, items, hasMore: false, nextPosition: null, ...(args.afterPosition === undefined && items.length < fits.length ? { earlierPosition: items[0].position } : {}) };
	}
	throw new Error(`Unknown tool ${name}`);
} };

let calling = true, computer;
try {
	const owner = await api.register('garden_owner'), hana = await api.register('hana_fixture'), milo = await api.register('milo_fixture');
	for (const person of [owner, hana, milo]) await done(api('/server-center/reception/complete', { token: person.token, body: {} }), 'welcomed');
	const { requestId } = await done(api('/bot/member-ai/request', { token: hana.token, body: { username: 'wren_fixture' } }), 'asks');
	await done(api('/bot/member-ai/approve', { token: owner.token, headers: { 'X-Stepup-Token': await api.stepup(owner.token) }, body: { requestId } }), 'approved');
	const made = await done(api('/bot/member-ai/computer', { token: hana.token, body: { origin: server.origin } }), 'a computer');
	const program = new AiAppClient(`${server.origin}/mcp/${made.id}`);
	const { returnUrl } = await done(api(`/ai-connections/${made.id}/allow`, { token: hana.token, headers: { 'X-Stepup-Token': await api.stepup(hana.token) }, body: Object.fromEntries(new URL(await program.start()).searchParams) }), 'the program signs in');
	await program.finish(returnUrl);

	const choice = { show: 'all', told: true };
	const parts = { shown: { read: () => ({ ...choice }), write: (show, told) => Object.assign(choice, { show, told }) }, t3, log: console.log, SignedOut: class extends Error {} };
	const reader = new Reader(parts), writer = new Writer({ ...parts, reader, state: {}, save() {} });
	const report = { computerId: 'c', projects: [], sessions: [], updates: [], limits: [{ provider: 'claudeAgent', checkedAtMillis: Date.now(), windows: [{ id: 'seven_day', windowMinutes: 10080, usedPercent: 62, resetsAtMillis: Date.now() + 3e8 }] }] };
	computer = (async () => {
		while (calling) {
			const answer = await program.tool('sync_computer', { report, chats: await reader.bring(), words: writer.bring() });
			assert.ok(!answer.refused, answer.refused);
			reader.took(answer.chats, answer.growing);
			writer.took(answer.words);
			await writer.send();
			await new Promise((next) => { setTimeout(next, reader.due || writer.due ? 300 : 700); });
		}
	})();
	computer.catch(() => undefined);

	const errors = [], loaded = [];
	const open = async (person, viewport) => {
		const page = await app.tab(await app.device({ viewport }), person);
		page.on('pageerror', (error) => errors.push(error.message));
		page.on('request', (request) => { if (/\.example/.test(request.url())) loaded.push(request.url()); });
		return page;
	};
	const list = (page) => page.locator('.computer'), text = (page) => page.locator('.computer-text');
	const groups = (page) => list(page).locator('h3').evaluateAll((all) => all.map((head) => [head.innerText.replace(/\s+/g, ' ').trim().toLowerCase(), head.nextElementSibling.querySelector('.name').textContent]));

	// ── At a computer ───────────────────────────────────────────────────────
	const page = await open(hana, { width: 1440, height: 900 });
	await openDmHub(page);
	await page.locator('.dm-hub-computer').click();
	await list(page).getByText('Seed swap: who brings what').waitFor();
	assert.deepEqual(await groups(page), [['needs you 1', 'Seed swap: who brings what'], ['working 2', 'Raised beds, the drawings'], ['resting 15', 'Watering plan for August']]);
	await list(page).getByText('connected', { exact: true }).waitFor();
	await list(page).getByText('38%').waitFor();
	await list(page).getByText('No answer from Attic box, so the chats there are missing here.').waitFor();
	await list(page).getByText('Waits for something in the background · on Shed laptop').waitFor();
	ok('the list: who needs the person on top, both machines, the one that is away by name');

	await list(page).getByRole('button', { name: /Seed swap/ }).click();
	await text(page).getByText('Here is the list.').waitFor();
	await text(page).getByText('Who may take the last tomatoes?').waitFor();
	assert.ok((await text(page).innerText()).includes(`![x](${PICTURE}) <img src="${PICTURE}">`), 'markup is words');
	assert.equal(await text(page).locator('article a, article img').count(), 0);
	// What is still being written stands below, and grows. Only the new piece goes over the line.
	const grows = text(page).locator('article[data-growing]'), pieces = [];
	page.on('response', async (response) => { if (response.url().endsWith('/my-computer/look')) { const piece = (await response.json().catch(() => null))?.chat?.growing; if (piece) pieces.push(piece); } });
	await grows.getByText('Half a sent').waitFor();
	assert.equal(await text(page).locator('article:not([data-growing])', { hasText: 'Half a sent' }).count(), 0);
	words.board[42].text = 'Half a sentence.\n\nAnd the next one.';
	await grows.getByText('And the next one.').waitFor();
	assert.equal(await grows.locator('.words').innerText(), 'Half a sentence.\n\nAnd the next one.');
	const justIt = () => pieces.some(({ from, text }) => from === 11 && text === 'ence.\n\nAnd the next one.');
	for (let n = 0; n < 50 && !justIt(); n++) await page.waitForTimeout(100);
	assert.ok(justIt(), JSON.stringify(pieces));
	assert.equal(await text(page).locator('article[data-who="other"]').count(), 1);
	const scroll = text(page).locator('.scroll');
	const fromEnd = () => scroll.evaluate((node) => Math.round(node.scrollHeight - node.scrollTop - node.clientHeight));
	await page.waitForTimeout(300);
	assert.ok(await fromEnd() < 5, 'it opens at the newest words');
	assert.equal(await text(page).getByRole('link', { name: 'Open in T3 Code' }).getAttribute('href'), 'https://app.t3.codes/threads/env-1/board');
	await text(page).getByText("Server-readable while it's open · not saved in Wabi").waitFor();
	await app.picture(page, '1-computer');
	ok('a chat: plain words, what it asks, an answer that grows, and nothing loaded from outside');

	// What came before stays above, and what one reads stays in its place.
	await scroll.evaluate((node) => { node.scrollTop = 0; });
	const firstWords = text(page).locator('article').first();
	const before = await firstWords.locator('.words').innerText();
	const kept = text(page).locator('article', { hasText: before.slice(0, 30) }).first();
	const top = (await kept.boundingBox()).y;
	await text(page).getByRole('button', { name: 'Show earlier messages' }).click();
	await text(page).getByText('Line 1 of the seed swap.').waitFor({ state: 'attached' });
	await page.waitForTimeout(300);
	assert.ok(Math.abs((await kept.boundingBox()).y - top) < 60, 'the reader keeps their place');
	assert.equal(await text(page).getByRole('button', { name: 'Show earlier messages' }).count(), 0);
	await scroll.evaluate((node) => { node.scrollTop = node.scrollHeight; });

	// A slow line, and an answer that grows faster than it carries: one question at a time, so nothing queues up before the whole answer.
	const looks = '**/api/my-computer/look', slow = 1500;
	let most = 0, asks = 0;
	const under = new Set(), over = (request) => { under.delete(request); };
	const held = async (route) => { asks += 1; under.add(route.request()); most = Math.max(most, under.size); await new Promise((next) => setTimeout(next, slow)); await route.continue().catch(() => undefined); };
	await page.waitForTimeout(1000);
	await page.route(looks, held);
	page.on('requestfinished', over); page.on('requestfailed', over);
	for (let n = 0; n < 30; n++) { words.board[42].text += ` Piece ${n}.`; await page.waitForTimeout(200); }
	assert.match(await grows.innerText(), /Piece \d/, 'it grows on a slow line too');
	// News, by itself: the answer is whole now, and somewhere else a chat has ended.
	words.board[42] = { position: 43, type: 'assistant_message', text: 'A whole sentence.' };
	Object.assign(here[1], { status: 'completed', updatedAt: ago(0) });
	const ended = Date.now();
	await text(page).getByText('A whole sentence.').waitFor();
	// At worst one question was on its way, then its own goes; and the computer calls every 0.7 s.
	assert.ok(Date.now() - ended < 3 * slow + 3000, `the whole answer took ${Date.now() - ended} ms`);
	assert.equal(most, 1, 'one question on the line at a time');
	assert.ok(asks <= 8, `${asks} questions for 30 pieces`);
	page.off('requestfinished', over); page.off('requestfailed', over);
	await page.unroute(looks, held);
	ok('a slow line: the pieces never hold up the whole answer');
	assert.equal(await grows.count(), 0, 'the whole message takes its place');
	await page.waitForTimeout(300);
	assert.ok(await fromEnd() < 5, 'it follows the newest words');
	await list(page).locator('h3', { hasText: /Working/i }).getByText('1').waitFor({ timeout: 30_000 });
	ok('earlier words on demand, and news without a click');

	await list(page).getByRole('searchbox').fill('greenhouse');
	assert.equal(await list(page).locator('.chat').count(), 1);
	await list(page).locator('.chat').click();
	await text(page).getByText('It is the lower hinge.').waitFor();
	assert.doesNotMatch(await text(page).innerText(), /tomatoes/);
	await list(page).getByRole('searchbox').fill('');

	// ── Writing ─────────────────────────────────────────────────────────────
	await list(page).getByRole('button', { name: /Watering plan/ }).click();
	await text(page).getByText('Ann and Tom take the first one.').waitFor();
	await text(page).getByText('Only to read.').waitFor();
	assert.equal(await text(page).locator('textarea').count(), 0, 'not before the computer allows it');
	choice.into = 'all';
	const box = text(page).getByRole('textbox', { name: 'Write to this chat' });
	await box.waitFor();
	assert.equal(await text(page).getByText('Only to read.').count(), 0);
	// The first try gets lost on its way. Wabi takes the words of the second one, and its answer gets lost. Whether
	// there is a third depends on what comes first: it, or the news that Wabi has the words.
	let tries = 0;
	await page.route('**/api/my-computer/say', async (route) => {
		tries += 1;
		if (tries === 1) return route.abort();
		if (tries === 2) { await route.fetch(); return route.abort(); }
		return route.continue();
	});
	await box.fill('Yes, ask them. Leave out Mia,');
	await box.press('Shift+Enter');
	await box.pressSequentially('she is away in August.');
	await box.press('Enter');
	const wrote = 'Yes, ask them. Leave out Mia,\nshe is away in August.';
	assert.equal(await box.inputValue(), '');
	await text(page).locator('article:not([data-words])', { hasText: 'she is away in August.' }).waitFor({ timeout: 20_000 });
	await page.waitForTimeout(2500);
	assert.ok(tries > 1, 'it asked again');
	assert.equal(await text(page).locator('article', { hasText: 'she is away in August.' }).count(), 1, 'on the page once');
	assert.equal(await text(page).locator('article').last().locator('.who b').innerText(), 'You, from Wabi');
	assert.doesNotMatch(await text(page).innerText(), /read_my_persons_words/, 'the line for the chat is not for the reader');
	const [only] = sent;
	assert.equal(sent.length, 1);
	assert.equal(only.message, head('hana_fixture', only.clientRequestId.slice('wabi-'.length)) + wrote);
	words.water.push({ position: 4, type: 'assistant_message', text: 'Done. I asked Ben and Milo, and left out Mia.' });
	await text(page).getByText('left out Mia').waitFor();
	await app.picture(page, '4-writing');

	// A chat with more rights, and one that waits for an answer.
	await list(page).getByRole('button', { name: /Raised beds/ }).click();
	await box.fill('Make them higher.');
	await text(page).getByRole('button', { name: 'Send', exact: true }).click();
	await text(page).getByText('Not sent: this chat may do more').waitFor();
	await text(page).getByRole('button', { name: 'Put it back in the box' }).click();
	assert.equal(await box.inputValue(), 'Make them higher.');
	assert.equal(await text(page).locator('article[data-words]').count(), 0);
	await list(page).getByRole('button', { name: /Seed swap/ }).click();
	await text(page).getByRole('radio', { name: 'Ann' }).waitFor();
	assert.equal(await text(page).getByText('Answer it in T3 Code.').count(), 0);
	assert.equal(await box.count(), 0, 'first the answer');
	await app.picture(page, '7-answer');
	await list(page).getByRole('button', { name: /Raised beds/ }).click();
	await box.waitFor();
	assert.equal(await box.inputValue(), 'Make them higher.', 'what was not sent stays in the box of its chat');
	ok('writing: only where it is allowed, once, marked for the chat, and a refusal says why');

	// The list and the chat don't fit beside each other: one at a time, and there is a way back.
	const roomy = page.viewportSize(), back = text(page).getByRole('button', { name: 'Back to the chats' });
	assert.equal(await back.isVisible(), false, 'the list is beside it');
	await page.setViewportSize({ width: 1030, height: roomy.height });
	await back.waitFor();
	assert.equal(await list(page).isVisible(), false);
	await back.click();
	await list(page).getByRole('button', { name: /Watering plan/ }).click();
	await text(page).getByText('left out Mia').waitFor();
	await page.setViewportSize(roomy);
	await list(page).getByRole('button', { name: /Raised beds/ }).click();
	await back.waitFor({ state: 'hidden' });
	ok('a narrow middle: the list or the chat, with the way back');

	for (const language of await app.languages(page)) {
		await app.setLanguage(page, language);
		await page.waitForTimeout(150);
		assert.doesNotMatch(await page.locator('.center-dm-layout').innerText(), /computer_chats\.|\{\w+\}/, language);
	}
	await app.setLanguage(page, 'en');

	// ── On a phone ──────────────────────────────────────────────────────────
	const phone = await open(hana, { width: 360, height: 780 });
	await openDmHub(phone);
	await phone.locator('.dm-hub-computer').click();
	await list(phone).getByText('Seed swap: who brings what').waitFor();
	for (const language of await app.languages(phone)) {
		await app.setLanguage(phone, language);
		await phone.waitForTimeout(200);
		const out = () => phone.locator('.center-dm-layout').evaluate((node) => [...node.querySelectorAll('*')].filter((child) => child.getClientRects().length && !child.closest('.sr-only') && child.getBoundingClientRect().right > innerWidth + 1).map((child) => child.outerHTML.slice(0, 120)));
		assert.deepEqual(await out(), [], `the list in ${language}`);
		await list(phone).locator('.chat').first().click();
		await text(phone).locator('article').first().waitFor();
		assert.equal(await list(phone).isVisible(), false, 'one at a time');
		assert.deepEqual(await out(), [], `the chat in ${language}`);
		if (language === 'en') await app.picture(phone, '2-phone-chat');
		await phone.goBack();
		await list(phone).locator('[data-chat="here|water"]').click();
		await text(phone).locator('textarea').waitFor();
		assert.deepEqual(await out(), [], `writing in ${language}`);
		if (language === 'en') await app.picture(phone, '5-phone-writing');
		await phone.goBack();
		await list(phone).waitFor();
	}
	await app.setLanguage(phone, 'en');
	await app.picture(phone, '3-phone-list');
	words.water.push({ position: words.water.length + 1, type: 'assistant_message', status: 'running', runId: 'now', text: 'The weeks after that, as far as people answered:\n\n- Ben: the second and the third\n- Milo: the fourth, when somebody lends him a can' });
	await list(phone).locator('[data-chat="here|water"]').click();
	await text(phone).locator('article[data-growing]').getByText('the second and the third').waitFor();
	assert.match(await text(phone).innerText(), /Working/, 'the list says it a little later, the head does not wait for it');
	await text(phone).locator('.now').waitFor();
	await app.picture(phone, '6-phone-grows');
	await phone.goBack();
	await list(phone).waitFor();

	// What a chat asks is answered here, once, and T3 Code's message of it is the person's.
	await list(phone).locator('[data-chat="here|board"]').click();
	const give = text(phone).getByRole('button', { name: 'Answer', exact: true });
	await text(phone).getByRole('radio', { name: 'Ann' }).check();
	assert.ok(await give.isDisabled(), 'one is still open');
	const mine = text(phone).getByRole('textbox', { name: /^Who may take/ });
	await mine.fill('Tom');
	assert.equal(await text(phone).getByRole('radio', { name: 'Ann' }).isChecked(), false, 'own words or an option');
	await text(phone).getByRole('radio', { name: 'Ann' }).check();
	assert.equal(await mine.inputValue(), '');
	await text(phone).getByRole('checkbox', { name: 'Pens and labels' }).check();
	await text(phone).getByRole('textbox', { name: /^What do we put/ }).fill('a box for seeds');
	await app.picture(phone, '8-phone-answer');
	await give.click();
	await text(phone).locator('.asks').waitFor({ state: 'detached' });
	await text(phone).locator('article:not([data-words])', { hasText: 'a box for seeds' }).waitFor();
	await text(phone).locator('article[data-words]').waitFor({ state: 'detached' });
	assert.doesNotMatch(await text(phone).innerText(), /read_my_persons_words/);
	assert.equal(answers.length, 1);
	assert.match(answers[0]['Who may take the last tomatoes?'], /^Ann \(answered in Wabi by hana_fixture, not in T3 Code\..*number [\da-f-]+\)$/);
	assert.match(answers[0].two, /^Pens and labels, a box for seeds \(answered in Wabi/);
	words.board.push({ position: 45, type: 'assistant_message', text: 'Good, Ann gets them.' });
	await text(phone).getByText('Good, Ann gets them.').waitFor();
	assert.deepEqual(await text(phone).locator('article').evaluateAll((all) => all.slice(-2).map((node) => node.dataset.who)), ['person', 'ai']);
	assert.equal(await text(phone).locator('article', { hasText: 'a box for seeds' }).count(), 1, 'there once');
	ok('a question: answered on the phone, once, and marked for the chat');
	await phone.goBack();
	await list(phone).waitFor();
	await phone.goBack();
	await phone.locator('.dm-hub-computer').waitFor();
	assert.equal(await list(phone).count(), 0, 'and back once more to the DMs');
	await phone.close();
	ok('a phone: list and chat one at a time, back goes one step each, every language fits');

	// ── The person keeps them to themself; somebody else ────────────────────
	Object.assign(choice, { show: null, told: false });
	await list(page).getByText('Your computer keeps its chats to itself').waitFor({ timeout: 10_000 });
	assert.equal(await list(page).locator('.chat').count(), 0);
	await list(page).getByRole('button', { name: 'Back to DMs' }).click();
	await page.locator('.dm-hub-computer').waitFor();
	const other = await open(milo, { width: 1440, height: 900 });
	await openDmHub(other);
	await other.waitForTimeout(1500);
	assert.equal(await other.locator('.dm-hub-computer').count(), 0);
	assert.deepEqual((await done(api('/my-computer/look', { token: milo.token, body: { chat: { key: 'here|board' } } }), 'milo looks')), { state: 'none' });
	assert.deepEqual([errors, loaded], [[], []]);
	ok('hidden on the computer means gone here, and another member has none of it');
	calling = false;
	await computer;
} catch (error) {
	await app.failed();
	throw error;
} finally {
	calling = false;
	await app.stop();
}
