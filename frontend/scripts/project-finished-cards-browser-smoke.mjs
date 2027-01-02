// A project with many finished cards and long texts in them, as real ones get: the board comes without those
// texts, and wherever somebody wants one it is there. Nothing of them is ever lost on the way.
// It starts an empty server of its own. With LINE=1 it also says how long the first look takes on a weak line.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_SMOKE_SCREENSHOTS ?? tmpdir()}/finished-cards-`);
const ok = (what) => console.log(`ok  ${what}`);
async function api(path, token, body, method = body ? 'POST' : 'GET') {
	for (;;) {
		const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
		if (response.status === 429) { await new Promise((done) => setTimeout(done, 1500)); continue; }
		const data = await response.json().catch(() => null);
		assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
		return data;
	}
}
const password = randomUUID();
const mina = await api('/api/auth/register', null, { username: 'Mina', handle: 'mina', password });
const token = mina.accessToken;
const made = await api('/api/channels', token, { name: 'Market stall', channel_type: 'planning' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
const card = (title, status, fields = {}) => api(`/api/projects/${room}/tasks`, token, { operationId: randomUUID(), title, status, priority: 'medium', ...fields });
const now = async (one) => api(`/api/projects/${room}/tasks/${one.taskId}`, token);
// Words in a made-up order: a text of one repeated line would weigh nothing when it is packed.
const WORDS = 'stall market rain table jar label honey van early rope tent cloth price change customer basil bread corner spare crate lamp battery weather list paint sign neighbour permit river bridge'.split(' ');
let seed = 7;
const word = () => WORDS[(seed = (seed * 48271) % 2147483647) % WORDS.length];
const text = (length) => { let all = ''; while (all.length < length) all += `${word()}${seed % 9 ? ' ' : `. ${seed % 1000}\n`}`; return all; };
const MANY = Number(process.env.CARDS ?? 120);
for (let n = 1; n <= MANY; n++) await card(`Finished thing ${n}`, 'done', { description: text(2500), notes: text(5500), checklist: [1, 2, 3, 4].map((step) => ({ id: randomUUID(), title: text(40).trim(), done: step < 4 })) });
const sign = await card('Paint the sign', 'done', { description: 'Use the green paint.\nTwo coats are enough.', notes: 'The tin stands behind the marmalade', checklist: [{ id: 'a', title: 'Sand it', done: true }, { id: 'b', title: 'Second coat', done: false }] });
const van = await card('Pack the van', 'todo', { description: 'Heavy things first', notes: 'Ropes are in the shed', relatedTaskIds: [sign.taskId] });
const TEXTS = ['description', 'notes', 'checklist'];
const sameTexts = async (one, what) => { const is = await now(one); for (const key of TEXTS) assert.deepEqual(is[key], one[key], `${what}: ${key}`); return is; };

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
page.setDefaultTimeout(10_000);
page.on('pageerror', (error) => errors.push(error.message));
/** What the page asks the project for. */
const asked = [];
page.on('response', (response) => { const url = new URL(response.url()); if (url.pathname.includes(`/projects/${room}/`)) asked.push(url.pathname.split(room)[1] + url.search); });
const lists = () => asked.filter((path) => path.startsWith('/tasks') && !path.includes('changedSince'));
const until = async (what, test) => { for (const end = Date.now() + 8000; Date.now() < end; await page.waitForTimeout(50)) if (await test()) return; assert.fail(what); };
const board = page.locator('.shared-project-board');
const key = (name) => board.getByRole('button', { name, exact: true });
async function open() {
	const tabs = page.locator('.project-tabs');
	for (let tries = 0; tries < 6 && !(await tabs.isVisible()); tries++) {
		await page.locator('.channel-sidebar-container').getByText('Market stall', { exact: true }).filter({ visible: true }).first().click();
		await tabs.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await board.locator('.kanban-card').first().waitFor({ timeout: 180_000 });
}
const dialog = page.getByRole('dialog').filter({ has: page.locator('#card-description') });
const field = (id) => dialog.locator(`#${id}`).inputValue();
/** That title and no longer number: thing 3 is not thing 30. */
const titled = (title) => new RegExp(`${title}(?!\\d)`);
const face = (title) => board.locator('.kanban-card').filter({ hasText: titled(title) }).first();

try {
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill('Mina', { timeout: 60_000 });
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	await open();
	assert.deepEqual(lists(), ['/tasks?texts=open']);
	assert.equal(await face('Paint the sign').locator('.card-description').textContent(), 'Use the green paint. Two coats are enough.');
	await page.screenshot({ path: `${shots}/board.png` });
	ok('the board comes without the texts of finished cards and looks as ever');

	await face('Paint the sign').locator('.card-open').click();
	await dialog.waitFor();
	assert.deepEqual([await field('card-description'), await field('card-notes'), await dialog.locator('.step__text').count()], [sign.description, sign.notes, 2]);
	assert.deepEqual(lists(), ['/tasks?texts=open', `/tasks/${sign.taskId}`]);
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached' });
	ok('a finished card opens with all its texts');

	// A line on which the text takes its time, and then does not come at all.
	let hold = true, answer = () => {};
	const first = (await api(`/api/projects/${room}/tasks`, token)).tasks.find(({ title }) => title === 'Finished thing 1');
	await page.route(`**/tasks/${first.taskId}`, async (route) => { if (!hold) return route.continue(); await new Promise((go) => { answer = go; }); await route.abort(); });
	await face('Finished thing 1').locator('.card-open').click();
	const waiting = page.getByRole('dialog').filter({ hasText: titled('Finished thing 1') });
	await waiting.locator('.start').waitFor();
	assert.equal(await dialog.count(), 0, 'nobody writes into a card whose text is not here');
	await page.screenshot({ path: `${shots}/waiting.png` });
	answer(); hold = false;
	await waiting.getByRole('button', { name: 'Retry' }).click();
	await dialog.waitFor();
	assert.equal(await field('card-notes'), first.notes);
	await dialog.locator('#card-title').fill('Finished thing one');
	await dialog.getByRole('button', { name: /^Save/ }).click();
	await dialog.waitFor({ state: 'detached' });
	assert.equal((await sameTexts(first, 'saved in the dialog')).title, 'Finished thing one');
	ok('while its text is on the way a card says what it has, and it can be asked for again');

	// Somebody else writes into it while it is open here, and their text does not get through: it must not be lost.
	const sixth = (await api(`/api/projects/${room}/tasks`, token)).tasks.find(({ title }) => title === 'Finished thing 6');
	let away = false;
	await page.route(`**/tasks/${sixth.taskId}`, (route) => (away && route.request().method() === 'GET' ? route.abort() : route.continue()));
	await face('Finished thing 6').locator('.card-open').click();
	await dialog.waitFor();
	const put = (change) => api(`/api/projects/${room}/tasks/${sixth.taskId}`, token, { expectedRevision: sixth.revision, title: sixth.title, description: sixth.description, status: sixth.status, priority: sixth.priority, ...change }, 'PUT');
	await put({ notes: 'Written by somebody else' });
	away = true;
	await dialog.locator('#card-title').fill('Finished thing six');
	const save = dialog.getByRole('button', { name: /^Save/ });
	for (const time of ['first', 'second']) {
		const refused = page.waitForResponse((response) => response.request().method() === 'PUT' && response.url().includes(sixth.taskId));
		await save.click();
		assert.equal((await refused).status(), 409, `the ${time} time`);
		await until('Save does not come back', async () => save.isEnabled());
	}
	assert.equal((await now(sixth)).notes, 'Written by somebody else', 'their text was written over');
	away = false;
	await until('their text does not arrive', async () => (await field('card-notes')) === 'Written by somebody else');
	assert.equal(await field('card-title'), 'Finished thing six');
	await save.click();
	await dialog.waitFor({ state: 'detached' });
	const both = await now(sixth);
	assert.deepEqual([both.title, both.notes, both.description], ['Finished thing six', 'Written by somebody else', sixth.description]);
	ok('what somebody else wrote meanwhile is kept, also when it does not get through');

	// Moved without ever having been opened.
	const second = (await api(`/api/projects/${room}/tasks`, token)).tasks.find(({ title }) => title === 'Finished thing 2');
	await face('Finished thing 2').locator('.card-open').press('[');
	await until('the card does not move', async () => (await now(second)).status === 'in_progress');
	await sameTexts(second, 'moved');
	ok('a finished card that is moved keeps its texts');

	await face('Finished thing 3').click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Copy text' }).click();
	const third = (await api(`/api/projects/${room}/tasks`, token)).tasks.find(({ title }) => title === 'Finished thing 3');
	await until('the text is not copied', async () => (await page.evaluate(() => navigator.clipboard.readText())) === `${third.title}\n\n${third.description.trim()}`);
	ok('Copy text copies all of it');

	await face('Pack the van').locator('.card-open').click();
	await dialog.locator('.linked__open').click();
	await dialog.getByText(sign.notes).waitFor();
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached' });

	await page.reload();
	await waitForAppShell(page);
	await open();
	asked.length = 0;
	await key('Table').click();
	const find = board.getByRole('searchbox', { name: 'Filter tasks' });
	await board.locator('.pick').filter({ hasText: titled('Finished thing 5') }).first().click();
	const fifth = (await api(`/api/projects/${room}/tasks`, token)).tasks.find(({ title }) => title === 'Finished thing 5');
	// Beside the table, or over it where there is no room.
	await page.getByText(fifth.checklist[3].title, { exact: true }).filter({ visible: true }).first().waitFor();
	const over = page.getByRole('dialog').filter({ hasText: 'Finished thing 5' });
	if (await over.count()) { await page.keyboard.press('Escape'); await over.waitFor({ state: 'detached' }); }
	assert.equal(lists().filter((path) => path === '/tasks').length, 0);
	// From far down in its description: what a card shows of it would be found without the texts.
	const deep = fifth.description.slice(300).split('\n').slice(1).find((line) => line.length > 40);
	await find.fill(deep.slice(0, 40).trim());
	await until('words in the text of a finished card are not found', async () => (await board.locator('.pick > span').allTextContents()).join() === 'Finished thing 5');
	await find.fill(deep.slice(0, 30).trim());
	await find.fill('heavy');
	await until('words in an open card are not found', async () => (await board.locator('.pick > span').allTextContents()).join() === 'Pack the van');
	assert.equal(lists().filter((path) => path === '/tasks').length, 1, 'all the texts come once');
	await page.screenshot({ path: `${shots}/table.png` });
	ok('the Table shows the text of the chosen card, and a search finds words in all of them');

	if (process.env.LINE) {
		// Four looks: the code of the board comes over the line too, and then it is in the browser's store already.
		const line = await context.newCDPSession(page), got = new Map();
		await line.send('Network.enable');
		line.on('Network.responseReceived', ({ requestId, response }) => { const url = new URL(response.url); if (url.protocol.startsWith('http')) got.set(requestId, { path: (url.pathname + url.search).replace(room, '…'), stored: response.fromDiskCache || response.fromPrefetchCache }); });
		line.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => Object.assign(got.get(requestId) ?? {}, { kB: +(encodedDataLength / 1000).toFixed(1), ms: Date.now() }));
		// Not by catching requests: Playwright switches the browser's store off for that.
		await page.unrouteAll({ behavior: 'ignoreErrors' });
		await page.addInitScript(() => { if (!sessionStorage.getItem('as-it-was')) return; const real = window.fetch; window.fetch = (what, how) => real(typeof what === 'string' ? what.replace('?texts=open', '') : what, how); });
		for (const [name, old, stored] of [['now, first time', false, false], ['as it was, first time', true, false], ['now', false, true], ['as it was', true, true]]) {
			// The address leads back to where somebody was, and the board must not be here before the line gets slow.
			await page.locator('.channel-sidebar-container').getByText('general', { exact: true }).filter({ visible: true }).first().click();
			await page.locator('.project-tabs').waitFor({ state: 'detached' });
			if (!stored) await line.send('Network.clearBrowserCache');
			await page.evaluate((old) => (old ? sessionStorage.setItem('as-it-was', '1') : sessionStorage.removeItem('as-it-was')), old);
			await page.reload(); await waitForAppShell(page);
			assert.equal(await page.locator('.project-tabs').count(), 0);
			await page.waitForTimeout(5000);
			got.clear();
			await line.send('Network.emulateNetworkConditions', { offline: false, latency: 600, downloadThroughput: 12_500, uploadThroughput: 6_250 });
			const began = Date.now();
			await open();
			const seen = (Date.now() - began) / 1000;
			await page.waitForTimeout(12_000);
			const came = [...got.values()].filter(({ stored }) => !stored).sort((a, b) => (b.kB ?? 0) - (a.kB ?? 0));
			console.log(`line  ${name}: the cards stand there after ${seen.toFixed(1)} s, ${came.reduce((sum, { kB }) => sum + (kB ?? 0), 0).toFixed(0)} kB came`, came.slice(0, 12).map(({ path, kB, ms }) => `${path.split('/').slice(-2).join('/')} ${kB} kB ${((ms - began) / 1000).toFixed(1)} s`).join(', '));
			await line.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
		}
	}
	assert.deepEqual(errors, []);
	console.log(`all fine; pictures in ${shots}`);
} catch (error) {
	await page.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	console.error(error, asked.slice(-12), errors, shots);
	process.exitCode = 1;
} finally {
	await browser.close();
	await server.stop();
}
