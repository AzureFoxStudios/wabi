// Search in a project: a decision, a wiki page, a card and a chat message are found by their words, each opens
// where it stands, and a room somebody is not in gives nothing. It starts an empty server of its own
// (disposable-server.mjs).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_SMOKE_SCREENSHOTS ?? tmpdir()}/project-search-`);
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
	await enterProject(tab);
	return tab;
}
async function enterProject(tab) {
	await waitForAppShell(tab);
	const tabs = tab.locator('.project-tabs');
	for (let tries = 0; tries < 6 && !(await tabs.isVisible()); tries++) {
		const channels = tab.locator('.mobile-bottom-nav').getByRole('button', { name: 'Channels', exact: true });
		if (await channels.isVisible()) await channels.click();
		await tab.getByText('New kitchen', { exact: true }).filter({ visible: true }).first().click();
		await tabs.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await tabs.waitFor();
}
import { view } from './project-view.mjs';
const fits = async (tab, what) => {
	const wide = await tab.locator(what).evaluate((node) => node.scrollWidth - node.clientWidth);
	assert(wide <= 1, `${what} is ${wide}px wider than its place`);
};
try {
	await card('Paint the kitchen', { notes: 'Two coats of sage green' });
	await api(`${project}/decisions`, owner, { operationId: randomUUID(), question: 'Which colour for the walls?', answer: 'Sage green', reason: 'It hides marks', approve: true });
	await api(`${project}/decisions`, owner, { operationId: randomUUID(), question: 'Which colour for the door?', answer: 'Sage green too', approve: false });
	await api(`/api/wiki/${room}/pages`, owner, { title: 'Colours', body: 'The shop calls our sage green number 14.' });
	const other = await api('/api/channels', owner, { name: 'Surprise party', channel_type: 'planning' });
	const secret = other.channelId ?? other.channel_id ?? other.id ?? other.channel?.channelId ?? other.channel?.id;
	await api(`/api/projects/${secret}/tasks`, owner, { operationId: randomUUID(), title: 'Sage green cake for milo', status: 'todo', priority: 'medium' });

	const hana = await open('hana');
	await view(hana, 'Catch up');
	const trigger = hana.getByRole('button', { name: 'Search project', exact: true });
	assert.equal(await hana.locator('.project-tabs').getByText('Search', { exact: true }).count(), 0);
	await trigger.click();
	await hana.locator('.search input[type=search]:focus').waitFor();
	await hana.keyboard.press('Escape');
	await hana.locator('.project-tabs button.active').filter({ hasText: 'Catch up' }).waitFor();
	await hana.locator('.search-project:focus').waitFor();
	await trigger.click();
	const place = hana.locator('.search');
	await place.getByLabel('Search this project').fill('sage GREEN');
	await hana.keyboard.press('Enter');
	await place.getByText('Found: 4').waitFor();
	const hit = (words) => place.locator('li').filter({ hasText: words });
	await hit('Which colour for the walls?').getByText('Agreed', { exact: false }).waitFor();
	await hit('Which colour for the door?').getByText('Suggested', { exact: false }).waitFor();
	assert.equal(await hit('Colours').locator('mark').count(), 2);
	await hana.screenshot({ path: `${shots}/1-search.png` });
	ok('one search finds a card, decisions and a wiki page, and an idea does not look agreed');

	await place.getByLabel('All rooms I am in').check();
	await place.getByText('Found: 5').waitFor();
	await hit('Sage green cake for milo').getByText('Surprise party', { exact: false }).waitFor();
	await hit('Paint the kitchen').getByRole('button').click();
	await hana.getByRole('dialog').first().getByLabel('Title').waitFor();
	assert.equal(await hana.getByRole('dialog').first().getByLabel('Title').inputValue(), 'Paint the kitchen');
	ok('a hit opens the card, and all rooms means the rooms this person is in');

	const phone = await open('milo', { width: 390, height: 844 });
	await phone.getByRole('button', { name: 'Search project', exact: true }).click();
	await phone.locator('.search').getByLabel('Search this project').fill('sage green');
	await phone.keyboard.press('Enter');
	await phone.locator('.search').getByLabel('All rooms I am in').check();
	await phone.locator('.search').getByText('Found: 4').waitFor();
	assert.equal(await phone.getByText('cake').count(), 0);
	await fits(phone, '.search');
	await phone.screenshot({ path: `${shots}/2-phone.png` });
	ok('somebody else finds nothing of a room that is closed to them, also on a phone');

	// Somebody who hides everything on this device: what was said and the files wait under their cover here too.
	const { album } = await api('/api/albums', owner, { scopeType: 'channel', scopeId: room, name: 'Tiles' });
	await api(`/api/albums/${album.id}/items`, owner, { attachmentUrl: '/uploads/made-up-tile.png', attachmentName: 'sage green tile.png', attachmentMime: 'image/png' });
	const asked = [];
	phone.on('request', (request) => { if (request.url().includes('/uploads/made-up-tile')) asked.push(request.url()); });
	const files = phone.locator('.search');
	const again = async (words) => { await files.getByLabel('Search this project').fill(words); await phone.keyboard.press('Enter'); };
	await phone.evaluate(() => {
		const kept = JSON.parse(localStorage.getItem('wabi.displayEnhancements.settings') ?? '{}');
		localStorage.setItem('wabi.displayEnhancements.settings', JSON.stringify({ ...kept, spoilerAllMessagesEnabled: true }));
	});
	await phone.reload();
	await enterProject(phone);
	await phone.getByRole('button', { name: 'Search project', exact: true }).click();
	await again('sage green tile');
	await files.getByText('Found: 1').waitFor();
	await files.locator('li').getByText('spoiler', { exact: false }).waitFor();
	assert.equal(await files.locator('li').getByText('tile').count(), 0);
	await phone.waitForTimeout(600);
	assert.deepEqual(asked, []);
	assert.equal(await files.locator('li img').count(), 0);
	await phone.screenshot({ path: `${shots}/3-hidden.png` });
	ok('a file that is covered here is found without its name, and nothing of it is fetched');
	await files.locator('li button').click({ button: 'right' });
	const menu = phone.getByRole('menu');
	await menu.waitFor();
	assert.doesNotMatch(await phone.locator('.menu-layer').evaluate((layer) => layer.outerHTML), /tile|Download|Copy/);
	await phone.keyboard.press('Escape');
	await menu.waitFor({ state: 'detached' });
	assert.deepEqual(asked, []);
	ok('its menu knows no more: no name, no download and nothing to copy');
	await files.locator('li button').click();
	await phone.locator('.viewer').getByText('Spoiler', { exact: true }).first().waitFor();
	await phone.waitForTimeout(600);
	assert.deepEqual(asked, []);
	ok('pressed, it opens in the gallery of its project, still under its cover');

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
