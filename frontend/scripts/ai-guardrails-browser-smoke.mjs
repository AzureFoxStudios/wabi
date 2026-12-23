// Guardrails for AI use, the way people meet them: the real app in a real browser, a real
// (disposable) server, the worker program and the connector of this repository, and a stand-in for
// the paid AI that only counts how often it was called.
//
//   node scripts/ai-guardrails-browser-smoke.mjs
//
// It starts empty servers of its own (disposable-server.mjs). WABI_E2E_URL names another one for the
// main part, which must be empty too: this makes its owner account. Never point it at one in use.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createConnector } from '../../scripts/wabi-project-mcp.mjs';
import { runWorker } from '../../scripts/wabi-project-worker.mjs';
import { emptyServer } from './disposable-server.mjs';
import { openAdmin, resizeWindow, waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-ai-guardrails-shots-`);
const passed = [], errors = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
const password = randomUUID();

/** One server with its owner, three members, a Project they are all in, and helpers to talk to it. */
async function world(options) {
	const server = await emptyServer(options), base = server.origin;
	const ask = async (path, token, body, method = body ? 'POST' : 'GET', headers = {}) => {
		const bearer = token ? { Authorization: token.startsWith('Bot ') ? token : `Bearer ${token}` } : {};
		const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...bearer, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
		return { status: response.status, data: await response.json().catch(() => null) };
	};
	const api = async (...args) => {
		const { status, data } = await ask(...args);
		assert(status < 300, `${args[0]}: ${status} ${JSON.stringify(data)}`);
		return data;
	};
	assert.equal((await api('/api/setup/status')).setupRequired, true, 'this server already has an owner; use an empty one');
	const people = {};
	for (const name of ['gardener', 'hana', 'milo']) {
		people[name] = await api('/api/auth/register', null, { username: name, handle: name, password });
	}
	const { gardener, ...members } = people;
	const proof = { 'X-Stepup-Token': (await api('/api/auth/stepup', gardener.accessToken, { password })).stepupToken };
	const room = async (name, kind) => {
		const made = await api('/api/channels', gardener.accessToken, { name, channel_type: kind });
		const id = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
		for (const person of Object.values(members)) await api(`/api/channels/${id}/join`, person.accessToken, {});
		return id;
	};
	const bot = async (username, project) => {
		const made = await api('/api/bot/create', gardener.accessToken, { username }, 'POST', proof);
		const id = made.botUserId ?? made.userId ?? made.id;
		await api('/api/bot/project-access', gardener.accessToken, { botUserId: id, channelId: project, allow: true }, 'POST', proof);
		return { id, name: username, token: made.token ?? made.botToken };
	};
	return { ...server, base, ask, api, people, proof, room, bot };
}

// The stand-in for a paid AI. It answers what `say` holds and counts the calls.
const ai = { calls: 0, say: () => ({ tool: 'complete', arguments: { reply: 'Beans like sun.' } }) };
const standIn = createServer((request, response) => {
	request.resume().on('end', () => {
		ai.calls += 1;
		response.setHeader('Content-Type', 'application/json');
		response.end(JSON.stringify({ model: 'stand-in', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(ai.say()) } }] }));
	});
});
await new Promise((resolve) => standIn.listen(0, '127.0.0.1', resolve));

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
async function open(base, who, viewport = { width: 1200, height: 950 }) {
	const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
	page.setDefaultTimeout(15000);
	page.on('pageerror', (error) => errors.push(error.message));
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill(who);
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	// The owner of a new server is taken to the first-time set-up; this skips it, as a person would.
	await waitForAppShell(page);
	return page;
}
async function openTab(page, name) {
	const tab = page.locator('.project-tabs').getByRole('button', { name });
	for (let tries = 0; tries < 6 && !(await tab.isVisible()); tries++) {
		await page.getByText('Garden club', { exact: true }).first().click();
		await tab.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await tab.click();
	return page;
}
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const pick = async (page, control, option) => {
	await control.click();
	await page.locator('[role=menuitemradio], [role=option]').filter({ hasText: new RegExp(`^\\s*${option}\\s*$`) }).click();
};
/** The choices behind a menu button, read with the menu open: `look` must find what it is about. */
const choices = async (page, control, look) => {
	await control.click();
	const items = page.getByRole('menuitemradio');
	await items.first().waitFor();
	await look(items);
	await page.keyboard.press('Escape');
	await items.first().waitFor({ state: 'hidden' });
};
/** The part on a phone. Takes the picture with the page tall enough to show all of it. */
async function onPhone(page, part, name) {
	const before = page.viewportSize();
	await resizeWindow(page, { width: 390, height: 844 });
	await part.scrollIntoViewIfNeeded();
	assert.equal(await fits(page), true, `${name} is wider than a phone`);
	const box = await part.boundingBox();
	assert(box.x >= 0 && box.x + box.width <= 390, `${name}: ${JSON.stringify(box)}`);
	await page.setViewportSize({ width: 390, height: 1600 });
	await part.screenshot({ path: `${shots}/${name}-phone.png` });
	await page.setViewportSize(before);
}

const servers = [];
let current;
try {
	const w = await world();
	servers.push(w);
	const { gardener, hana, milo } = w.people;
	const project = await w.room('Garden club', 'planning');
	const paid = await w.bot('hana-bot', project), open_ = await w.bot('club-bot', project);
	const runs = `/api/projects/${project}/runs`;
	const request = (person, bot, extra = {}) => w.ask(runs, person.accessToken, { operationId: randomUUID(), botUserId: bot.id, mode: 'work', prompt: 'When do beans go out?', providerConsent: true, ...extra });
	const runOf = async (id) => (await w.api(runs, gardener.accessToken)).runs.find((run) => run.runId === id);
	const work = (bot) => runWorker({ wabi: w.base, channel: project, botToken: bot.token, provider: `http://127.0.0.1:${standIn.address().port}`, apiKey: 'stand-in', model: 'stand-in' }, { once: true, limitDelayMs: 500 });

	// 1. The owner marks the bot, and nobody but the member can use it.
	const owner = current = await openTab(await open(w.base, 'gardener'), 'Assistant');
	const panel = owner.locator('.sponsors');
	await panel.getByText('hana-bot', { exact: true }).waitFor();
	await pick(owner, panel.getByLabel('hana-bot: marked as paid for by'), 'hana');
	await panel.getByText('hana has not shared it with this Project. Only they can do that.').waitFor();
	assert.equal(await panel.getByRole('switch').count(), 0, 'the owner has no switch to share');
	await panel.screenshot({ path: `${shots}/1-owner-panel.png` });
	await onPhone(owner, panel, '1-owner-panel');
	ok('the owner marks a bot as paid for by a member and is offered no way to share it');

	const miloPage = current = await openTab(await open(w.base, 'milo'), 'Assistant');
	const service = miloPage.getByLabel('Worker service');
	await service.waitFor();
	assert.equal(await miloPage.locator('.sponsors').count(), 0);
	await choices(miloPage, service, async (items) => {
		assert.equal(await items.filter({ hasText: 'hana-bot' }).isDisabled(), true);
		assert.equal(await items.filter({ hasText: 'club-bot' }).isDisabled(), false);
	});
	await miloPage.locator('.assistant form').screenshot({ path: `${shots}/2-other-member.png` });
	await onPhone(miloPage, miloPage.locator('.assistant form'), '2-other-member');
	assert.equal((await request(milo, paid)).status, 403);
	assert.equal(ai.calls, 0);
	ok('another member sees why the bot is not available, and a request sent around the app is refused');

	const own = await request(hana, paid);
	assert.equal(own.status, 200, JSON.stringify(own.data));
	await work(paid);
	assert.equal((await runOf(own.data.runId)).status, 'completed');
	assert.equal(ai.calls, 1);
	ok('the member uses the bot for their own request, through the real worker program');

	// 2. The member shares it, somebody asks, and the share is taken back while the request waits.
	const hanaPage = current = await openTab(await open(w.base, 'hana'), 'Assistant');
	const mine = hanaPage.locator('.sponsors');
	await mine.getByRole('switch').click();
	await mine.getByText('Saved.').waitFor();
	assert.equal(await mine.getByRole('switch').getAttribute('aria-checked'), 'true');
	await mine.screenshot({ path: `${shots}/3-member-shares.png` });
	await onPhone(hanaPage, mine, '3-member-shares');
	const asked = await request(milo, paid);
	assert.equal(asked.status, 200, JSON.stringify(asked.data));
	await mine.getByRole('switch').click();
	await hanaPage.waitForFunction(() => document.querySelector('.sponsors [role=switch]')?.getAttribute('aria-checked') === 'false');
	await mine.getByText('Saved.').waitFor();
	const before = ai.calls;
	// Asked to do one request, the worker stops when it may not take it.
	await assert.rejects(work(paid), /could not be claimed/);
	assert.equal(ai.calls, before, 'the paid AI was called after the share ended');
	assert.equal((await runOf(asked.data.runId)).status, 'paused');
	current = miloPage;
	const waiting = miloPage.locator('.run').filter({ hasText: 'Waiting: the member who is marked' });
	await waiting.waitFor();
	await waiting.screenshot({ path: `${shots}/4-stopped.png` });
	assert.equal((await w.ask(`${runs}/${asked.data.runId}/control`, milo.accessToken, { expectedRevision: (await runOf(asked.data.runId)).revision, action: 'resume' })).status, 403);
	ok('a share that was taken back stops the waiting request before the AI is called, and the page says why');

	// 3. Only the person who asked, or staff above them, moves a request to another bot.
	const mineToo = await request(milo, open_);
	const paused = await w.api(`${runs}/${mineToo.data.runId}/control`, milo.accessToken, { expectedRevision: mineToo.data.revision, action: 'pause' });
	await w.api('/api/addons/project-workers/switch', gardener.accessToken, { enabled: true }, 'POST', w.proof);
	const pcs = [];
	for (const [bot, name] of [[open_, 'Shed'], [await w.bot('second-bot', project), 'Porch']]) {
		const workerId = randomUUID();
		await w.api(`/api/projects/${project}/workers`, `Bot ${bot.token}`, { workerId, name, harness: 'api_worker', provider: '127.0.0.1', model: 'stand-in' });
		pcs.push(workerId);
	}
	const move = (person) => w.ask(`${runs}/${mineToo.data.runId}/control`, person.accessToken, { expectedRevision: paused.revision, action: 'resume', workerId: pcs[1] });
	assert.equal((await move(hana)).status, 403);
	current = hanaPage;
	const theirs = hanaPage.locator('.run').filter({ hasText: 'Only the person who asked, or staff above them' }).filter({ hasText: 'club-bot' });
	await theirs.waitFor();
	await theirs.screenshot({ path: `${shots}/5-move.png` });
	const theirMenus = await theirs.locator('[aria-haspopup=menu]').all();
	assert.ok(theirMenus.length, 'the request has a menu to look in');
	for (const menu of theirMenus) {
		await choices(hanaPage, menu, async (items) => assert.equal(await items.filter({ hasText: 'Porch' }).count(), 0));
	}
	assert.equal((await move(milo)).status, 200);
	ok('somebody else is not offered another bot for the request and is refused; the person who asked may');

	// 4. Bots are paused: the page says so, and requests wait.
	await w.api('/api/admin/policies/bots_paused', gardener.accessToken, { paused: true }, 'POST', w.proof);
	current = miloPage;
	await miloPage.locator('.paused-banner').waitFor();
	assert.equal((await request(milo, open_)).status, 200);
	await miloPage.locator('.assistant').screenshot({ path: `${shots}/6-paused.png` });
	await onPhone(miloPage, miloPage.locator('.paused-banner'), '6-paused');
	await w.api('/api/admin/policies/bots_paused', gardener.accessToken, { paused: false }, 'POST', w.proof);
	await miloPage.locator('.paused-banner').waitFor({ state: 'detached' });
	ok('while bots are paused the page says that requests wait, and stops saying it afterwards');

	// 5. The owner sets how much an AI writes; the connector gets the answer it can pass on.
	current = owner;
	await openAdmin(owner);
	await owner.locator('.admin-center-stage').getByRole('navigation', { name: 'Server Center sections', exact: true }).getByRole('button', { name: 'AI', exact: true }).click();
	const row = owner.locator('.ai-work');
	const forum = row.getByLabel('AI posts in a row in a forum'), writes = row.getByLabel('Writes a minute in one room');
	await forum.waitFor();
	assert.deepEqual([await forum.inputValue(), await writes.inputValue()], ['10', '20']);
	await writes.fill('0');
	assert.equal(await writes.getAttribute('aria-invalid'), 'true');
	assert.equal(await row.getByRole('button', { name: 'Save numbers' }).isDisabled(), true);
	await writes.fill('2');
	await row.getByRole('button', { name: 'Save numbers' }).click();
	await row.getByText('Saved.').waitFor();
	await row.screenshot({ path: `${shots}/7-limits.png` });
	await onPhone(owner, row, '7-limits');
	const connector = createConnector({ version: 1, serverUrl: w.base, channelId: project, botToken: open_.token });
	const page_ = await w.api(`/api/wiki/${project}/pages`, milo.accessToken, { title: 'Beans', body: 'Sow in May. Water in the evening.' });
	const call = (name, args = {}) => connector(name, args).then((value) => ({ value }), (error) => ({ refused: error.message }));
	const listed = (await call('list_wiki')).value;
	const known = listed.pages?.[0] ?? listed.items?.[0];
	const pageId = known.pageId ?? page_.pageId;
	const wrote = await call('update_wiki', { pageId, expectedUpdatedAtMicros: known.updatedAtMicros, body: 'Beans are a kind of tree.' });
	assert(wrote.value, wrote.refused);
	assert((await call('create_card', { operationId: randomUUID(), title: 'Buy seeds' })).value);
	const refused = await call('create_card', { operationId: randomUUID(), title: 'One too many' });
	assert.match(refused.refused ?? '', /reached its write limit in this room/);
	assert.equal((await w.ask(`/api/projects/${project}/tasks`, milo.accessToken, { operationId: randomUUID(), title: 'A person is not slowed down', status: 'todo', priority: 'medium' })).status, 200);
	const cards = JSON.stringify(await w.api(`/api/projects/${project}/tasks`, milo.accessToken));
	assert(cards.includes('Buy seeds') && cards.includes('not slowed down') && !cards.includes('One too many'));
	ok('with the number at two, the connector is told to wait at the third write, nothing is stored and a person goes on');

	// 6. A person brings back what the AI wrote over.
	const wikiPage = current = miloPage;
	await openTab(wikiPage, 'Wiki');
	await wikiPage.getByText('Beans are a kind of tree.').first().waitFor();
	await wikiPage.getByRole('button', { name: 'Edited once' }).click();
	await wikiPage.getByText('Replaced by club-bot').first().waitFor();
	await wikiPage.screenshot({ path: `${shots}/8-wiki-revisions.png` });
	await wikiPage.setViewportSize({ width: 390, height: 844 });
	await wikiPage.waitForTimeout(600); // the channel list slides away
	assert.equal(await fits(wikiPage), true);
	await wikiPage.screenshot({ path: `${shots}/8-wiki-revisions-phone.png` });
	await wikiPage.setViewportSize({ width: 1200, height: 950 });
	await wikiPage.getByText('Replaced by club-bot').first().click();
	await wikiPage.getByRole('button', { name: /Restore/ }).first().click();
	const sure = wikiPage.getByRole('dialog').getByRole('button', { name: /Restore/ });
	if (await sure.isVisible().catch(() => false)) await sure.click();
	await wikiPage.getByText('Sow in May. Water in the evening.').first().waitFor();
	ok('the wiki says which AI replaced the text, and a person brings it back');

	// 7. A server that cannot read who pays.
	const broken = await world({ files: { 'bot_ai_sponsors.json': '{ not json' } });
	servers.push(broken);
	const there = await broken.room('Garden club', 'planning');
	const helper = await broken.bot('club-bot', there);
	const start = (person) => broken.ask(`/api/projects/${there}/runs`, person.accessToken, { operationId: randomUUID(), botUserId: helper.id, mode: 'chat', prompt: 'Hello', providerConsent: true });
	assert.equal((await start(broken.people.gardener)).status, 503);
	const member = current = await openTab(await open(broken.base, 'milo'), 'Assistant');
	await member.getByText('Ask the server owner to repair it on this page.', { exact: false }).waitFor();
	assert.equal(await member.locator('.sponsors button').count(), 0);
	await member.locator('.sponsors').screenshot({ path: `${shots}/9-unreadable-member.png` });
	const repair = current = await openTab(await open(broken.base, 'gardener'), 'Assistant');
	const damaged = repair.locator('.sponsors');
	await damaged.getByRole('button', { name: 'Repair…' }).click();
	await damaged.screenshot({ path: `${shots}/9-unreadable-owner.png` });
	await onPhone(repair, damaged, '9-unreadable-owner');
	await damaged.getByRole('button', { name: 'Start again' }).click();
	await damaged.getByText('Saved.').waitFor();
	assert.equal((await start(broken.people.gardener)).status, 200);
	assert.equal((await start(broken.people.milo)).status, 403);
	await damaged.screenshot({ path: `${shots}/9-repaired.png` });
	ok('with a damaged file nothing starts, both people read why, and the owner repairs it: the bot is then the owner’s own');

	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ passed: passed.length, shots }));
} catch (error) {
	await current?.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	console.error(`Pictures: ${shots}`);
	throw error;
} finally {
	await browser.close();
	standIn.close();
	for (const server of servers) await server.stop();
}
