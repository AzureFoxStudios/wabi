// The workroom of a project: an AI says what it is doing, a claimed card alone counts as nothing said, and
// a card changes hands only when somebody takes it. The AI is a real bot account with its own key. It starts
// an empty server of its own (disposable-server.mjs).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_SMOKE_SCREENSHOTS ?? tmpdir()}/project-workroom-`);
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function ask(path, token, body, method = body ? 'POST' : 'GET', extra = {}) {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}), ...extra }, ...(body ? { body: JSON.stringify(body) } : {}) });
	return { status: response.status, data: await response.json().catch(() => null) };
}
async function api(...args) {
	const { status, data } = await ask(...args);
	assert(status >= 200 && status < 300, `${args[0]}: ${status} ${JSON.stringify(data)}`);
	return data;
}
const password = randomUUID();
const signUp = async (name) => `Bearer ${(await api('/api/auth/register', null, { username: name, handle: name, password })).accessToken}`;
const owner = await signUp('hana');
const milo = await signUp('milo');
const made = await api('/api/channels', owner, { name: 'New kitchen', channel_type: 'planning' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
await api(`/api/channels/${room}/join`, milo, {});
const project = `/api/projects/${room}`;
const card = (title, more = {}, who = owner) => api(`${project}/tasks`, who, { operationId: randomUUID(), title, status: 'todo', priority: 'medium', ...more });

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
let page;
async function open(name, viewport = { width: 1280, height: 860 }) {
	const context = await browser.newContext({ viewport });
	const tab = page = await context.newPage();
	tab.setDefaultTimeout(15000);
	tab.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
	await tab.goto(base);
	await tab.locator('input[autocomplete="username"]').first().fill(name);
	await tab.locator('input[type="password"]').first().fill(password);
	await tab.keyboard.press('Enter');
	await waitForAppShell(tab);
	const tabs = tab.locator('.project-tabs');
	for (let tries = 0; tries < 6 && !(await tabs.isVisible()); tries++) {
		const channels = tab.locator('.mobile-bottom-nav').getByRole('button', { name: 'Channels', exact: true });
		if (await channels.isVisible()) await channels.click();
		await tab.getByText('New kitchen', { exact: true }).filter({ visible: true }).first().click();
		await tabs.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await tabs.waitFor();
	return tab;
}
const view = (tab, name) => tab.locator('.project-tabs').getByRole('button', { name, exact: true }).click();
const fits = async (tab, what) => {
	const wide = await tab.locator(what).evaluate((node) => node.scrollWidth - node.clientWidth);
	assert(wide <= 1, `${what} is ${wide}px wider than its place`);
};
try {
	const tiles = await card('Order the tiles');
	const floor = await card('Lay the floor');
	const proof = await api('/api/auth/stepup', owner, { password });
	const stepped = { 'X-Stepup-Token': proof.stepupToken ?? proof.stepup_token ?? proof.token };
	const bot = await api('/api/bot/create', owner, { username: 'helperai' }, 'POST', stepped);
	await api('/api/bot/project-access', owner, { botUserId: bot.botUserId, channelId: room, allow: true }, 'POST', stepped);
	const key = `Bot ${bot.botToken}`;
	await api(`${project}/tasks/${tiles.taskId}/claim`, key, { expectedRevision: tiles.revision });

	const hana = await open('hana');
	await view(hana, 'Workroom');
	const place = hana.locator('.workroom');
	await place.getByText('Nobody has said that they are at work.').waitFor();
	const silent = place.locator('section').filter({ has: hana.getByRole('heading', { name: 'In progress, nobody said more' }) }).last();
	await silent.getByText('Order the tiles').waitFor();
	await silent.getByText('helperai (AI)').waitFor();
	ok('a card that an AI claimed is listed as not known, not as somebody at work');

	await api(`${project}/workroom/me`, key, { state: 'working', taskId: tiles.taskId, note: 'Comparing three shops' });
	await place.getByLabel('A few words, if you like').fill('Clearing the room');
	await place.getByRole('button', { name: 'Say it' }).click();
	const said = (name) => place.locator('.person').filter({ hasText: name });
	await said('hana').getByText('Clearing the room').waitFor();
	await said('helperai (AI)').getByText('at work', { exact: true }).waitFor();
	await silent.waitFor({ state: 'detached' });
	ok('what a person and an AI say about themselves stands side by side');

	const offer = await api(`${project}/handovers`, key, { operationId: randomUUID(), taskId: tiles.taskId, done: 'Three prices are in the notes', left: 'Call the shop and order' });
	const row = place.locator('.offer').filter({ hasText: 'Order the tiles' });
	await row.getByText('not taken yet', { exact: false }).waitFor();
	assert.equal((await api(`${project}/tasks/${tiles.taskId}`, owner)).assigneeUserId, bot.botUserId);
	await hana.screenshot({ path: `${shots}/1-workroom.png` });
	await row.getByRole('button', { name: 'Take it over' }).click();
	await row.waitFor({ state: 'detached' });
	await place.getByText('Order the tiles: taken over by hana', { exact: false }).waitFor();
	assert.notEqual((await api(`${project}/tasks/${tiles.taskId}`, owner)).assigneeUserId, bot.botUserId);
	assert.equal((await ask(`${project}/handovers/${offer.handoverId}/answer`, milo, { expectedRevision: offer.revision, answer: 'accept' })).status, 409);
	ok('an offered card stays with the AI until a person takes it, and then only once');

	const phone = await open('milo', { width: 390, height: 844 });
	await view(phone, 'Workroom');
	await phone.getByRole('button', { name: 'Hand over a card' }).click();
	const form = phone.locator('.offer-form');
	await form.getByRole('button', { name: /^Card/ }).click();
	await phone.getByRole('menuitemradio', { name: 'Lay the floor' }).click();
	await form.getByLabel('What is left').fill('All of it, the tiles come on Friday');
	await phone.screenshot({ path: `${shots}/2-phone-hand-over.png` });
	await form.getByRole('button', { name: 'Offer it' }).click();
	await phone.locator('.offer').getByText('Lay the floor').waitFor();
	await fits(phone, '.workroom');
	assert.equal((await api(`${project}/tasks/${floor.taskId}`, owner)).assigneeUserId ?? null, null);
	ok('a person hands a card over on a phone');

	assert.deepEqual(errors, []);
	console.log(`${passed.length} checks passed; pictures in ${shots}`);
} catch (error) {
	await page?.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	console.error(`failed after: ${passed.at(-1) ?? 'nothing'}; pictures in ${shots}`);
	throw error;
} finally {
	await browser.close();
	await server.stop();
}
